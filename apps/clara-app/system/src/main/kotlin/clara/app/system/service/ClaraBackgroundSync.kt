package clara.app.system.service

import android.content.Context
import android.os.Build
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
import clara.app.system.calendar.PhoneCalendarAccess
import clara.app.system.calendar.PhoneCalendarEvents
import clara.app.system.automation.AutomationLocalScheduler
import clara.app.system.contacts.PhoneContactAccess
import clara.app.system.context.PhoneContextAccess
import clara.app.system.context.PhoneContextWork
import clara.app.system.identity.DeviceIdentity
import clara.app.system.notifications.ClaraNotifications
import clara.app.system.notifications.PhoneNotificationCommands
import clara.app.system.notifications.PhoneNotificationSettings
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.files.DurableUploadQueue
import clara.app.system.files.LocalUploadStore
import clara.app.system.files.PipeFileUpload
import clara.app.system.health.PhoneHealthAccess
import clara.app.system.health.PhoneHealthCollector
import clara.app.system.notifications.ReminderScheduler
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.pipe.PipeConnection
import clara.app.system.pipe.PipeConnector
import clara.app.system.pipe.WebSocketPipeConnector
import clara.app.system.pipe.auth
import clara.app.system.pipe.hello
import clara.app.system.sync.MirrorDb
import clara.app.system.sync.SyncEngine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonPrimitive
import java.util.concurrent.TimeUnit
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
	val endpoint: BoxEndpoint,
)

/** Schedules and executes bounded catch-up without starting a background FGS. */
object ClaraBackgroundSync {
	internal const val PERIODIC_WORK = "clara-periodic-catch-up"
	internal const val ONE_TIME_WORK = "clara-one-time-catch-up"
	private const val TAG = "ClaraBackgroundSync"
	private const val TOTAL_TIMEOUT_MS = 4 * 60_000L
	private const val TOR_BOOTSTRAP_TIMEOUT_MS = 90_000L
	private val activeJob = AtomicReference<Job?>(null)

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
		DataSyncService.INSTANCE?.let {
			it.nudge()
			return
		}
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

	internal fun isTorBootstrapComplete(phase: String?): Boolean =
		TorRuntime.isBootstrapComplete(phase)

	suspend fun runNow(context: Context): BackgroundSyncOutcome =
		withContext(Dispatchers.IO) {
			if (DataSyncService.INSTANCE != null) return@withContext BackgroundSyncOutcome.LIVE_CHANNEL_ACTIVE
			val pairing = DataSyncService.backgroundPairing(context) ?: return@withContext BackgroundSyncOutcome.NOT_PAIRED
			val job = currentCoroutineContext().job
			if (!activeJob.compareAndSet(null, job)) return@withContext BackgroundSyncOutcome.LIVE_CHANNEL_ACTIVE
			try {
				withTimeoutOrNull(TOTAL_TIMEOUT_MS) {
					PipeTransportCoordinator.withTransport { catchUp(context.applicationContext, pairing) }
				}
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
		val calendarEvents = PhoneCalendarEvents(context, db)
		val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
		return try {
			PhoneCalendarAccess(context).reconcile(db)
			PhoneContactAccess(context).reconcile(db)
			PhoneContextAccess(context).reconcile(db)
			val healthAccess = PhoneHealthAccess(context)
			if (healthAccess.hasConfiguredCollection()) {
				healthAccess.reconcile(db)
				PhoneHealthCollector(context, healthAccess).collect(db, background = true)
			}
			val initialCalendarScan = calendarEvents.scanSelectedCalendars()
			tryRoute(
				endpoint = pairing.endpoint,
				acquireTorSocks = { TorRuntime.awaitSocksPort(context, TOR_BOOTSTRAP_TIMEOUT_MS) },
				attempt = { endpoint, socksPort ->
					val conn = openConnection(scope, endpoint, pairing.boxKey, socksPort)
					try {
						authenticate(conn, identity, pairing.user)
						val uploadStore = LocalUploadStore(context)
						val cancellations =
							DurableUploadQueue.drainCancellations(uploadStore) { pending ->
								PipeFileUpload(conn).cancel(pending.uploadId)
							}
						val uploads =
							DurableUploadQueue.drain(uploadStore) { pending ->
								PipeFileUpload(conn).upload(pending)
							}
						val engine = SyncEngine(scope, db).apply {
							onWriteAcked = { op, idemKey, _ ->
								if (op.startsWith("phone.notification.")) PhoneNotificationSettings(context).markSynced()
								if (op.startsWith("phone.calendar.")) PhoneCalendarAccess(context).markSynced()
								if (op.startsWith("phone.context.")) PhoneContextAccess(context).markSynced(idemKey)
								if (op.startsWith("phone.health.")) PhoneHealthAccess(context).markSynced(op, idemKey)
								if (op == "phone.contact.scan.finish" || op == "phone.contact.configure" || op == "phone.contact.purge") {
									PhoneContactAccess(context).markSynced()
								}
								if (op == "phone.calendar.configure") {
									PhoneCalendarAccess(context).markConfigurationAcknowledged(idemKey, db)
								}
							}
							onSynced = {
								ClaraNotifications.reconcile(context, db)
								PhoneNotificationCommands.reconcile(context, db)
								PhoneDeviceCommands.reconcile(context, db)
								PhoneContextWork.reconcile(context)
								ReminderScheduler.reconcile(context, db)
								AutomationLocalScheduler.reconcile(context, db)
							}
						}
						engine.catchUpOnce(conn)
						val calendarReport = calendarEvents.reconcileSelectedCalendars()
						val calendarErrors = initialCalendarScan.errors + calendarReport.errors
						if (calendarErrors.isNotEmpty()) error(calendarErrors.joinToString())
						if (
							calendarReport.appliedWrites > 0 ||
							calendarReport.failedWrites > 0 ||
							calendarReport.queuedUpserts > 0 ||
							calendarReport.queuedRemovals > 0
						) {
							engine.catchUpOnce(conn)
						}
						if (uploads.failures.isNotEmpty()) {
							error("${uploads.failures.size} staged upload(s) could not be synchronized")
						}
						if (cancellations.failures.isNotEmpty()) {
							error("${cancellations.failures.size} staged cancellation(s) could not be synchronized")
						}
						if (cancellations.deletionPending > 0) {
							error("${cancellations.deletionPending} cancelled staged upload(s) still need private-file cleanup")
						}
					} finally {
						conn.close()
					}
				},
			)
		} finally {
			scope.cancel()
			db.close()
		}
	}

	private suspend fun authenticate(
		conn: PipeConnection,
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

	private class BackgroundAuthRejected : RuntimeException()

	private fun openConnection(
		scope: CoroutineScope,
		endpoint: BoxEndpoint,
		boxKey: ByteArray,
		socksPort: Int,
	): PipeConnection =
		when (endpoint.transport) {
			BoxEndpoint.Transport.TOR ->
				PipeConnector(
					scope,
					endpoint,
					boxKey,
					socksPort = socksPort,
					connectTimeoutMs = 30_000,
				)
			BoxEndpoint.Transport.CLOUDFLARE ->
				WebSocketPipeConnector(
					scope,
					endpoint,
					connectTimeoutMs = 30_000,
				)
		}

	internal suspend fun tryRoute(
		endpoint: BoxEndpoint,
		acquireTorSocks: suspend () -> Int,
		attempt: suspend (BoxEndpoint, Int) -> Unit,
	): BackgroundSyncOutcome {
		return try {
			attempt(
				endpoint,
				if (endpoint.transport == BoxEndpoint.Transport.TOR) acquireTorSocks() else 0,
			)
			BackgroundSyncOutcome.SYNCED
		} catch (_: BackgroundAuthRejected) {
			BackgroundSyncOutcome.AUTH_REJECTED
		} catch (_: TimeoutCancellationException) {
			BackgroundSyncOutcome.RETRY
		} catch (cancelled: CancellationException) {
			throw cancelled
		} catch (t: Throwable) {
			runCatching { Log.w(TAG, "${endpoint.routeName.lowercase()} catch-up failed", t) }
			BackgroundSyncOutcome.RETRY
		}
	}

}

class ClaraCatchUpWorker(
	appContext: Context,
	params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
	override suspend fun doWork(): Result {
		val outcome = ClaraBackgroundSync.runNow(applicationContext)
		BackgroundProblemMonitor.record(applicationContext, outcome)
		if (outcome == BackgroundSyncOutcome.SYNCED) ClaraDataNotifications.notifyChanged(applicationContext)
		return ClaraBackgroundSync.workerResult(outcome)
	}
}
