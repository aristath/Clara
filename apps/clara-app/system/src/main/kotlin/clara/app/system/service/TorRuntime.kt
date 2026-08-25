package clara.app.system.service

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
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
				synchronized(lock) { service = null }
				poll?.cancel()
				mutableState.value = TorRuntimeState()
			}

			override fun onBindingDied(name: ComponentName) {
				val context = synchronized(lock) { appContext }
				if (context != null) runCatching { context.unbindService(this) }
				synchronized(lock) {
					service = null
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
					val port = runCatching { active.getSocksPort() }.getOrDefault(-1)
					val phase = runCatching { active.getInfo("status/bootstrap-phase") }.getOrNull()
					val ready = port > 0 && isBootstrapComplete(phase) && socksListenerReady(port)
					mutableState.value = TorRuntimeState(alive = true, socksPort = port.takeIf { ready })
					delay(500)
				}
			}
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
}
