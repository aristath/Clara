package clara.app.system.service

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.os.IBinder
import android.util.Log
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import net.freehaven.tor.control.TorControlConnection
import org.torproject.jni.TorService
import java.net.InetSocketAddress
import java.net.Socket

internal data class TorRuntimeState(
	val alive: Boolean = false,
	val socksPort: Int? = null,
)

/**
 * Owns exactly one embedded Tor instance for the lifetime of the app process.
 *
 * Tor's JNI runtime cannot be shut down and initialized again safely in the
 * same process. Android services and WorkManager jobs may come and go, so they
 * borrow this process-owned SOCKS listener instead of binding and unbinding
 * TorService independently. The binding is intentionally released only when
 * Android kills the process.
 */
internal object TorRuntime {
	private const val TAG = "TorRuntime"
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
	private val lock = Any()
	private val mutableState = MutableStateFlow(TorRuntimeState())
	val state = mutableState.asStateFlow()

	private var appContext: Context? = null
	private var binding = false
	private var bound = false
	private var service: TorService? = null
	private var recoveryControl: RecoveryControl? = null
	private var poll: Job? = null
	private var receiverRegistered = false
	private var bindAttempts = 0

	private val connection =
		object : ServiceConnection {
			override fun onServiceConnected(
				name: ComponentName,
				binder: IBinder,
			) {
				synchronized(lock) {
					service = (binder as TorService.LocalBinder).service
					binding = false
					bound = true
				}
				mutableState.value = TorRuntimeState(alive = true)
				startPolling()
			}

			override fun onServiceDisconnected(name: ComponentName) {
				synchronized(lock) {
					service = null
					closeRecoveryControlLocked()
				}
				poll?.cancel()
				mutableState.value = TorRuntimeState()
			}

			override fun onBindingDied(name: ComponentName) {
				val context = synchronized(lock) { appContext }
				if (context != null) runCatching { context.unbindService(this) }
				synchronized(lock) {
					service = null
					closeRecoveryControlLocked()
					binding = false
					bound = false
				}
				poll?.cancel()
				mutableState.value = TorRuntimeState()
				context?.let(::start)
			}

			override fun onNullBinding(name: ComponentName) {
				synchronized(lock) {
					binding = false
					bound = false
				}
				mutableState.value = TorRuntimeState()
			}
		}

	fun start(context: Context) {
		val application = context.applicationContext
		synchronized(lock) {
			appContext = application
			if (binding || bound) return
			binding = true
		}
		registerErrorReceiver(application)
		synchronized(lock) { bindAttempts += 1 }
		val accepted =
			runCatching {
				application.bindService(Intent(application, TorService::class.java), connection, Context.BIND_AUTO_CREATE)
			}.onFailure { Log.w(TAG, "Could not bind embedded Tor", it) }.getOrDefault(false)
		if (!accepted) {
			synchronized(lock) { binding = false }
			mutableState.value = TorRuntimeState()
		}
	}

	suspend fun awaitSocksPort(
		context: Context,
		timeoutMs: Long,
	): Int {
		start(context)
		return withTimeout(timeoutMs) {
			state.filter { it.socksPort != null }.first().socksPort!!
		}
	}

	internal fun isBootstrapComplete(phase: String?): Boolean =
		TOR_BOOTSTRAP_COMPLETE.containsMatchIn(phase.orEmpty())

	internal fun serviceIdentityForTest(): Int? = synchronized(lock) { service?.let(System::identityHashCode) }

	internal fun bindAttemptsForTest(): Int = synchronized(lock) { bindAttempts }

	internal fun socksPortFromInfo(info: String?): Int? =
		info
			.orEmpty()
			.splitToSequence(' ')
			.map { it.trim().removeSurrounding("\"") }
			.filterNot { it.startsWith("unix:") }
			.mapNotNull { it.substringAfterLast(':', missingDelimiterValue = "").toIntOrNull() }
			.firstOrNull { it in 1..65535 }

	private fun startPolling() {
		poll?.cancel()
		poll =
			scope.launch {
				while (isActive) {
					val active = synchronized(lock) { service }
					if (active == null) {
						mutableState.value = TorRuntimeState()
						return@launch
					}
					val control = controlConnection(active)
					val phase = runCatching { control?.getInfo("status/bootstrap-phase") }.getOrNull()
					val port =
						runCatching { socksPortFromInfo(control?.getInfo("net/listeners/socks")) }
							.getOrNull()
							?: -1
					val ready = port > 0 && isBootstrapComplete(phase) && socksListenerReady(port)
					mutableState.value = TorRuntimeState(alive = true, socksPort = port.takeIf { ready })
					delay(500)
				}
			}
	}

	/**
	 * tor-android 0.4.9.11 can observe creation of its control socket before
	 * that socket is accepting connections. Its single connection attempt then
	 * fails permanently even though Tor itself continues running. Prefer the
	 * library's controller when it is available; otherwise attach a second
	 * controller to Tor's app-private Unix socket and keep the same daemon.
	 */
	private fun controlConnection(active: TorService): TorControlConnection? {
		active.torControlConnection?.let { upstream ->
			synchronized(lock) { closeRecoveryControlLocked() }
			return upstream
		}
		synchronized(lock) { recoveryControl?.let { return it.connection } }
		val context = synchronized(lock) { appContext } ?: return null
		val recovered = runCatching { connectRecoveryControl(context) }.getOrNull() ?: return null
		return synchronized(lock) {
			if (service !== active) {
				recovered.close()
				null
			} else {
				recoveryControl?.close()
				recoveryControl = recovered
				Log.i(TAG, "Recovered Tor control connection through the app-private Unix socket")
				recovered.connection
			}
		}
	}

	private fun connectRecoveryControl(context: Context): RecoveryControl {
		val controlSocket =
			java.io.File(
				java.io.File(context.getDir(TorService::class.java.simpleName, Context.MODE_PRIVATE), "data"),
				"ControlSocket",
			)
		val socket = LocalSocket()
		try {
			socket.connect(LocalSocketAddress(controlSocket.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
			val connection = TorControlConnection(socket.inputStream, socket.outputStream)
			connection.launchThread(true)
			connection.authenticate(byteArrayOf())
			return RecoveryControl(socket, connection)
		} catch (failure: Throwable) {
			runCatching { socket.close() }
			throw failure
		}
	}

	private fun closeRecoveryControlLocked() {
		recoveryControl?.close()
		recoveryControl = null
	}

	private fun registerErrorReceiver(context: Context) {
		synchronized(lock) {
			if (receiverRegistered) return
			receiverRegistered = true
		}
		ContextCompat.registerReceiver(
			context,
			object : android.content.BroadcastReceiver() {
				override fun onReceive(
					context: Context?,
					intent: Intent?,
				) {
					if (intent?.action == TorService.ACTION_ERROR) {
						Log.w(TAG, "Tor error: ${intent.getStringExtra(Intent.EXTRA_TEXT)}")
					}
				}
			},
			android.content.IntentFilter(TorService.ACTION_ERROR),
			ContextCompat.RECEIVER_NOT_EXPORTED,
		)
	}

	private fun socksListenerReady(port: Int): Boolean =
		runCatching {
			Socket().use { socket -> socket.connect(InetSocketAddress("127.0.0.1", port), 500) }
		}.isSuccess

	private val TOR_BOOTSTRAP_COMPLETE = Regex("(?:^|\\s)PROGRESS=100(?:\\s|$)")

	private data class RecoveryControl(
		val socket: LocalSocket,
		val connection: TorControlConnection,
	) {
		fun close() {
			runCatching { socket.close() }
		}
	}
}
