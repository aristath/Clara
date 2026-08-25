package clara.app.system.service

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import clara.app.system.identity.DeviceIdentity
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.pipe.PipeConnector
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.SyncEngine
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonPrimitive
import org.torproject.jni.TorService
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

enum class BackgroundSyncOutcome {
	SYNCED,
	NOT_PAIRED,
	LIVE_CHANNEL_ACTIVE,
	AUTH_REJECTED,
	RETRY,
}

internal data class BackgroundPairing(
	val boxKey: ByteArray,
	val user: String?,
	val routes: List<BoxEndpoint>,
)

/** Schedules and executes bounded catch-up without starting a background FGS. */
object ClaraBackgroundSync {
	internal const val PERIODIC_WORK = "clara-periodic-catch-up"
	internal const val ONE_TIME_WORK = "clara-one-time-catch-up"
	private const val TAG = "ClaraBackgroundSync"
	private const val TOTAL_TIMEOUT_MS = 4 * 60_000L
	private const val TOR_BOOTSTRAP_TIMEOUT_MS = 90_000L
	private const val TOR_RESTART_GRACE_MS = 5_000L
	private val activeJob = AtomicReference<Job?>(null)
	private val torReleasedAt = AtomicLong(0)

	fun schedule(context: Context) {
		if (!DataSyncService.hasPairing(context)) return
		val request =
			PeriodicWorkRequestBuilder<ClaraCatchUpWorker>(15, TimeUnit.MINUTES)
				.setConstraints(networkConstraints())
				.setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 5, TimeUnit.MINUTES)
				.build()
		WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
			PERIODIC_WORK,
			ExistingPeriodicWorkPolicy.UPDATE,
			request,
		)
	}

	fun enqueueCatchUp(context: Context) {
		if (!DataSyncService.hasPairing(context)) return
		val request =
			OneTimeWorkRequestBuilder<ClaraCatchUpWorker>()
				.setInitialDelay(5, TimeUnit.SECONDS)
				.setConstraints(networkConstraints())
				.setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 5, TimeUnit.MINUTES)
				.build()
		WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
			ONE_TIME_WORK,
			ExistingWorkPolicy.REPLACE,
			request,
		)
	}

	fun cancel(context: Context) {
		cancelActive()
		val manager = WorkManager.getInstance(context.applicationContext)
		manager.cancelUniqueWork(ONE_TIME_WORK)
		manager.cancelUniqueWork(PERIODIC_WORK)
	}

	internal fun cancelActive() {
		activeJob.get()?.cancel()
	}

	internal fun noteTorReleased() {
		torReleasedAt.set(SystemClock.elapsedRealtime())
	}

	internal suspend fun awaitTorRestartGrace() {
		val waitMs = TOR_RESTART_GRACE_MS - (SystemClock.elapsedRealtime() - torReleasedAt.get())
		if (waitMs > 0) delay(waitMs)
	}

	internal fun isTorBootstrapComplete(phase: String?): Boolean =
		TOR_BOOTSTRAP_COMPLETE.containsMatchIn(phase.orEmpty())

	suspend fun runNow(context: Context): BackgroundSyncOutcome =
		withContext(Dispatchers.IO) {
			if (DataSyncService.INSTANCE != null) return@withContext BackgroundSyncOutcome.LIVE_CHANNEL_ACTIVE
			val pairing = DataSyncService.backgroundPairing(context) ?: return@withContext BackgroundSyncOutcome.NOT_PAIRED
			val job = currentCoroutineContext().job
			if (!activeJob.compareAndSet(null, job)) return@withContext BackgroundSyncOutcome.LIVE_CHANNEL_ACTIVE
			try {
				withTimeoutOrNull(TOTAL_TIMEOUT_MS) { catchUp(context.applicationContext, pairing) }
					?: BackgroundSyncOutcome.RETRY
			} finally {
				activeJob.compareAndSet(job, null)
			}
		}

	private suspend fun catchUp(
		context: Context,
		pairing: BackgroundPairing,
	): BackgroundSyncOutcome {
		val identity = DeviceIdentity(context)
		val db = MirrorDb(context)
		val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
		var tor: TorSocksLease? = null
		return try {
			tryBackgroundRoutes(
				routes = pairing.routes,
				acquireTorSocks = {
					val lease = tor ?: TorSocksLease(context).also { tor = it }
					lease.awaitPort(TOR_BOOTSTRAP_TIMEOUT_MS)
				},
				attempt = { endpoint, socksPort ->
					val conn =
						PipeConnector(
							scope,
							endpoint,
							pairing.boxKey,
							socksPort = socksPort,
							connectTimeoutMs = if (endpoint.rung == BoxEndpoint.Rung.TOR) 30_000 else 5_000,
						)
					try {
						authenticate(conn, identity, pairing.user)
						SyncEngine(scope, db).catchUpOnce(conn)
					} finally {
						conn.close()
					}
				},
			)
		} finally {
			tor?.close()
			scope.cancel()
			db.close()
		}
	}

	private suspend fun authenticate(
		conn: PipeConnector,
		identity: DeviceIdentity,
		user: String?,
	) {
		val hello = conn.request(conn.hello("phone"), timeoutMs = 20_000, expectTypes = setOf("hello.ack", "hello.reject"))
		if ((hello["t"] as? JsonPrimitive)?.content != "hello.ack") error("Clara rejected the phone protocol")
		val challenge = (hello["authChallenge"] as? JsonPrimitive)?.content
		if (challenge.isNullOrBlank()) error("Clara did not provide an authentication challenge")
		val auth =
			conn.request(
				conn.auth(identity.publicKeyBase64, identity.signAuthChallenge(challenge), user = user, label = Build.MODEL),
				timeoutMs = 20_000,
				expectTypes = setOf("auth.ack", "auth.reject"),
			)
		if ((auth["t"] as? JsonPrimitive)?.content != "auth.ack") throw BackgroundAuthRejected()
	}

	private fun networkConstraints(): Constraints =
		Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

	internal fun workerResult(outcome: BackgroundSyncOutcome): androidx.work.ListenableWorker.Result =
		when (outcome) {
			BackgroundSyncOutcome.RETRY -> androidx.work.ListenableWorker.Result.retry()
			else -> androidx.work.ListenableWorker.Result.success()
		}

	private class TorSocksLease(
		private val context: Context,
	) : AutoCloseable {
		private val connected = CompletableDeferred<TorService>()
		private var bound = false
		private val connection =
			object : ServiceConnection {
				override fun onServiceConnected(
					name: ComponentName,
					service: IBinder,
				) {
					connected.complete((service as TorService.LocalBinder).service)
				}

				override fun onServiceDisconnected(name: ComponentName) {
					if (!connected.isCompleted) connected.completeExceptionally(IllegalStateException("Tor disconnected"))
				}
			}

		suspend fun awaitPort(timeoutMs: Long): Int =
			withTimeout(timeoutMs) {
				if (!bound) {
					awaitTorRestartGrace()
					bound = context.bindService(Intent(context, TorService::class.java), connection, Context.BIND_AUTO_CREATE)
					if (!bound) error("Tor service unavailable")
				}
				val service = connected.await()
				while (true) {
					val port = service.getSocksPort()
					val phase = runCatching { service.getInfo("status/bootstrap-phase") }.getOrNull()
					if (port > 0 && isTorBootstrapComplete(phase) && socksListenerReady(port)) return@withTimeout port
					delay(500)
				}
				error("Tor did not publish a SOCKS port")
			}

		override fun close() {
			if (bound) {
				runCatching { context.unbindService(connection) }
				noteTorReleased()
			}
			bound = false
		}

		private fun socksListenerReady(port: Int): Boolean =
			runCatching {
				Socket().use { socket -> socket.connect(InetSocketAddress("127.0.0.1", port), 500) }
			}.isSuccess
	}

	private class BackgroundAuthRejected : RuntimeException()

	internal suspend fun tryBackgroundRoutes(
		routes: List<BoxEndpoint>,
		acquireTorSocks: suspend () -> Int,
		attempt: suspend (BoxEndpoint, Int?) -> Unit,
	): BackgroundSyncOutcome {
		for (route in routes) {
			try {
				val socks = if (route.rung == BoxEndpoint.Rung.TOR) acquireTorSocks() else null
				attempt(route, socks)
				return BackgroundSyncOutcome.SYNCED
			} catch (_: BackgroundAuthRejected) {
				return BackgroundSyncOutcome.AUTH_REJECTED
			} catch (cancelled: CancellationException) {
				throw cancelled
			} catch (t: Throwable) {
				runCatching { Log.w(TAG, "catch-up route failed: ${route.rung}", t) }
			}
		}
		return BackgroundSyncOutcome.RETRY
	}

	private val TOR_BOOTSTRAP_COMPLETE = Regex("(?:^|\\s)PROGRESS=100(?:\\s|$)")
}

class ClaraCatchUpWorker(
	appContext: Context,
	params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
	override suspend fun doWork(): Result = ClaraBackgroundSync.workerResult(ClaraBackgroundSync.runNow(applicationContext))
}
