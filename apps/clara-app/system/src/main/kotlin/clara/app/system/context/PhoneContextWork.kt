package clara.app.system.context

import android.Manifest
import android.app.PendingIntent
import android.bluetooth.BluetoothDevice
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import com.google.android.gms.location.ActivityRecognition
import com.google.android.gms.location.ActivityTransition
import com.google.android.gms.location.ActivityTransitionEvent
import com.google.android.gms.location.ActivityTransitionRequest
import com.google.android.gms.location.ActivityTransitionResult
import com.google.android.gms.location.DetectedActivity
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Android-managed local sampling; network catch-up remains a separate bounded worker. */
object PhoneContextWork {
	internal const val PERIODIC_WORK = "clara-phone-context-sampling"

	fun reconcile(context: Context) {
		val appContext = context.applicationContext
		val access = PhoneContextAccess(appContext)
		access.reconcile()
		val configuration = access.state().effective
		val workManager = WorkManager.getInstance(appContext)
		if (configuration.locationMode == PhoneLocationMode.BACKGROUND || configuration.deviceStateEnabled) {
			val request =
				PeriodicWorkRequestBuilder<PhoneContextSampleWorker>(
					configuration.sampleIntervalMinutes.toLong(),
					TimeUnit.MINUTES,
				).build()
			workManager.enqueueUniquePeriodicWork(PERIODIC_WORK, ExistingPeriodicWorkPolicy.UPDATE, request)
		} else {
			workManager.cancelUniqueWork(PERIODIC_WORK)
		}
		PhoneContextSubscriptions.reconcileAsync(appContext)
	}

	fun cancel(context: Context) {
		WorkManager.getInstance(context.applicationContext).cancelUniqueWork(PERIODIC_WORK)
		PhoneContextSubscriptions.removeAsync(context.applicationContext)
	}
}

class PhoneContextSampleWorker(
	appContext: Context,
	params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
	override suspend fun doWork(): Result {
		val access = PhoneContextAccess(applicationContext)
		access.reconcile()
		MirrorDb(applicationContext).use { it.prunePhoneContextObservations() }
		val configuration = access.state().effective
		if (configuration.locationMode == PhoneLocationMode.BACKGROUND) {
			PhoneLocationCollector(applicationContext, access).collectCurrent("background_sample", configuration.precision)
		}
		if (configuration.deviceStateEnabled) PhoneDeviceStateCollector(applicationContext, access).collect()
		PhoneContextSubscriptions.reconcile(applicationContext)
		ClaraBackgroundSync.enqueueCatchUp(applicationContext)
		return Result.success()
	}
}

internal object PhoneContextSubscriptions {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

	fun reconcileAsync(context: Context) {
		scope.launch { reconcile(context.applicationContext) }
	}

	fun removeAsync(context: Context) {
		scope.launch { remove(context.applicationContext) }
	}

	suspend fun reconcile(context: Context) {
		val state = PhoneContextAccess(context).state()
		reconcileActivity(context, state)
		reconcileGeofences(context, state)
	}

	suspend fun remove(context: Context) {
		if (ContextCompat.checkSelfPermission(context, Manifest.permission.ACTIVITY_RECOGNITION) == PackageManager.PERMISSION_GRANTED) {
			runCatching { ActivityRecognition.getClient(context).removeActivityTransitionUpdates(activityPendingIntent(context)).awaitResult() }
		}
		runCatching { LocationServices.getGeofencingClient(context).removeGeofences(geofencePendingIntent(context)).awaitResult() }
	}

	@Suppress("MissingPermission")
	private suspend fun reconcileActivity(
		context: Context,
		state: PhoneContextAccessState,
	) {
		val client = ActivityRecognition.getClient(context)
		val pending = activityPendingIntent(context)
		if (!state.effective.activityEnabled ||
			ContextCompat.checkSelfPermission(context, Manifest.permission.ACTIVITY_RECOGNITION) != PackageManager.PERMISSION_GRANTED
		) {
			runCatching { client.removeActivityTransitionUpdates(pending).awaitResult() }
			return
		}
		val transitions =
			SUPPORTED_ACTIVITIES.flatMap { type ->
				listOf(ActivityTransition.ACTIVITY_TRANSITION_ENTER, ActivityTransition.ACTIVITY_TRANSITION_EXIT).map { transition ->
					ActivityTransition.Builder().setActivityType(type).setActivityTransition(transition).build()
				}
			}
		runCatching { client.requestActivityTransitionUpdates(ActivityTransitionRequest(transitions), pending).awaitResult() }
			.onFailure { PhoneContextAccess(context).recordError(it.message ?: "Activity recognition could not be enabled") }
	}

	@Suppress("MissingPermission")
	private suspend fun reconcileGeofences(
		context: Context,
		state: PhoneContextAccessState,
	) {
		val client = LocationServices.getGeofencingClient(context)
		val pending = geofencePendingIntent(context)
		val enabled = state.places.filter(PhonePlace::enabled)
		if (state.effective.locationMode != PhoneLocationMode.BACKGROUND ||
			state.effective.precision != PhoneLocationPrecision.PRECISE ||
			!state.permissions.backgroundLocation || !state.permissions.preciseLocation || enabled.isEmpty()
		) {
			runCatching { client.removeGeofences(pending).awaitResult() }
			return
		}
		val geofences =
			enabled.map { place ->
				Geofence
					.Builder()
					.setRequestId(place.id)
					.setCircularRegion(place.latitude, place.longitude, place.radiusMeters.toFloat())
					.setExpirationDuration(Geofence.NEVER_EXPIRE)
					.setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER or Geofence.GEOFENCE_TRANSITION_EXIT or Geofence.GEOFENCE_TRANSITION_DWELL)
					.setLoiteringDelay(GEOFENCE_DWELL_MS)
					.setNotificationResponsiveness(GEOFENCE_RESPONSIVENESS_MS)
					.build()
			}
		val request = GeofencingRequest.Builder().setInitialTrigger(GeofencingRequest.INITIAL_TRIGGER_ENTER).addGeofences(geofences).build()
		runCatching {
			client.removeGeofences(pending).awaitResult()
			client.addGeofences(request, pending).awaitResult()
		}.onFailure { PhoneContextAccess(context).recordError(it.message ?: "Named-place monitoring could not be enabled") }
	}

	private fun activityPendingIntent(context: Context): PendingIntent =
		PendingIntent.getBroadcast(
			context,
			ACTIVITY_REQUEST_CODE,
			Intent(context, PhoneActivityTransitionReceiver::class.java),
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
		)

	private fun geofencePendingIntent(context: Context): PendingIntent =
		PendingIntent.getBroadcast(
			context,
			GEOFENCE_REQUEST_CODE,
			Intent(context, PhoneGeofenceReceiver::class.java),
			PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
		)
}

class PhoneActivityTransitionReceiver : BroadcastReceiver() {
	override fun onReceive(
		context: Context,
		intent: Intent,
	) {
		if (!ActivityTransitionResult.hasResult(intent)) return
		val result = ActivityTransitionResult.extractResult(intent) ?: return
		val pending = goAsync()
		CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
			try {
				val access = PhoneContextAccess(context)
				for (event in result.transitionEvents) {
					val transition = event.phoneTransition() ?: continue
					access.queueObservation(
						activityObservation(
							id = UUID.randomUUID().toString(),
							observedAt = transitionEventTime(event),
							activity = phoneActivity(event.activityType),
							confidence = null,
							transition = transition,
						),
					)
				}
			} finally {
				pending.finish()
			}
		}
	}
}

class PhoneGeofenceReceiver : BroadcastReceiver() {
	override fun onReceive(
		context: Context,
		intent: Intent,
	) {
		val event = GeofencingEvent.fromIntent(intent) ?: return
		if (event.hasError()) {
			PhoneContextAccess(context).recordError("Android geofencing failed with code ${event.errorCode}")
			return
		}
		val transition = phoneGeofenceTransition(event.geofenceTransition) ?: return
		val location = event.triggeringLocation
		val reading =
			location?.let {
				PhoneLocationReading(
					latitude = it.latitude,
					longitude = it.longitude,
					accuracyMeters = it.accuracy.toDouble().coerceAtLeast(0.0),
					provider = it.provider ?: "fused",
					isMock = it.isMock,
				)
			}
		val access = PhoneContextAccess(context)
		for (geofence in event.triggeringGeofences.orEmpty()) {
			runCatching {
				access.queueObservation(
					geofenceObservation(
						UUID.randomUUID().toString(),
						System.currentTimeMillis().coerceAtLeast(1),
						geofence.requestId.lowercase(),
						transition,
						reading,
					),
				)
			}
		}
	}
}

class PhoneContextRestoreReceiver : BroadcastReceiver() {
	override fun onReceive(
		context: Context,
		intent: Intent,
	) {
		if (intent.action in RESTORE_ACTIONS) PhoneContextWork.reconcile(context)
	}
}

class PhoneDeviceStateReceiver : BroadcastReceiver() {
	override fun onReceive(
		context: Context,
		intent: Intent,
	) {
		val pending = goAsync()
		CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
			try {
				val override = intent.bluetoothConnectionOverride()
				PhoneDeviceStateCollector(context).collect(override)
			} finally {
				pending.finish()
			}
		}
	}
}

private fun ActivityTransitionEvent.phoneTransition(): PhoneActivityTransition? =
	when (transitionType) {
		ActivityTransition.ACTIVITY_TRANSITION_ENTER -> PhoneActivityTransition.ENTER
		ActivityTransition.ACTIVITY_TRANSITION_EXIT -> PhoneActivityTransition.EXIT
		else -> null
	}

internal fun phoneGeofenceTransition(value: Int): PhoneGeofenceTransition? =
	when (value) {
		Geofence.GEOFENCE_TRANSITION_ENTER -> PhoneGeofenceTransition.ENTER
		Geofence.GEOFENCE_TRANSITION_EXIT -> PhoneGeofenceTransition.EXIT
		Geofence.GEOFENCE_TRANSITION_DWELL -> PhoneGeofenceTransition.DWELL
		else -> null
	}

private fun transitionEventTime(event: ActivityTransitionEvent): Long {
	val elapsedNow = android.os.SystemClock.elapsedRealtimeNanos()
	val ageMs = ((elapsedNow - event.elapsedRealTimeNanos).coerceAtLeast(0)) / 1_000_000
	return (System.currentTimeMillis() - ageMs).coerceAtLeast(1)
}

@Suppress("DEPRECATION")
private fun Intent.bluetoothConnectionOverride(): Pair<String, Boolean>? {
	if (action != BluetoothDevice.ACTION_ACL_CONNECTED && action != BluetoothDevice.ACTION_ACL_DISCONNECTED) return null
	val device = getParcelableExtra<BluetoothDevice>(BluetoothDevice.EXTRA_DEVICE) ?: return null
	return device.address to (action == BluetoothDevice.ACTION_ACL_CONNECTED)
}

private val SUPPORTED_ACTIVITIES =
	listOf(
		DetectedActivity.IN_VEHICLE,
		DetectedActivity.ON_BICYCLE,
		DetectedActivity.RUNNING,
		DetectedActivity.WALKING,
		DetectedActivity.STILL,
	)
private val RESTORE_ACTIONS = setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED)
private const val ACTIVITY_REQUEST_CODE = 20_101
private const val GEOFENCE_REQUEST_CODE = 20_102
private const val GEOFENCE_DWELL_MS = 5 * 60_000
private const val GEOFENCE_RESPONSIVENESS_MS = 2 * 60_000
