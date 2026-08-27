package clara.app.system.context

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.PowerManager
import androidx.core.content.ContextCompat
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.Granularity
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import com.google.android.gms.tasks.Task
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal class PhoneLocationCollector(
	context: Context,
	private val access: PhoneContextAccess = PhoneContextAccess(context),
	private val source: CurrentLocationSource = FusedCurrentLocationSource(context.applicationContext),
	private val sourceTimeoutMs: Long = LOCATION_SOURCE_TIMEOUT_MS,
) {
	init {
		require(sourceTimeoutMs > 0) { "Location source timeout must be positive" }
	}

	suspend fun collectCurrent(
		captureReason: String,
		requestedPrecision: PhoneLocationPrecision? = null,
		observationId: String = UUID.randomUUID().toString(),
	): PhoneContextObservation? {
		val state = access.state()
		if (state.effective.locationMode == PhoneLocationMode.OFF) return null
		if (captureReason == "background_sample" && state.effective.locationMode != PhoneLocationMode.BACKGROUND) return null
		val requested = requestedPrecision ?: state.effective.precision
		val precision =
			if (requested == PhoneLocationPrecision.PRECISE && state.effective.precision == PhoneLocationPrecision.PRECISE) {
				PhoneLocationPrecision.PRECISE
			} else {
				PhoneLocationPrecision.APPROXIMATE
			}
		return try {
			var completed = false
			val location =
				withTimeoutOrNull(sourceTimeoutMs) {
					source.current(precision).also { completed = true }
				} ?: run {
					access.recordError(
						if (completed) "Android could not determine the current location"
						else "Android location request timed out",
					)
				return null
			}
			val observation =
				locationObservation(
					id = observationId,
					observedAt = location.observedAt,
					reading = location.reading,
					precision = precision,
					captureReason = captureReason,
				)
			if (access.queueObservation(observation)) observation else null
		} catch (error: Throwable) {
			if (error is CancellationException) throw error
			access.recordError(error.message ?: "Android location collection failed")
			null
		}
	}
}

internal data class CollectedLocation(
	val reading: PhoneLocationReading,
	val observedAt: Long,
)

data class PhoneLocationPreview(
	val latitude: Double,
	val longitude: Double,
	val accuracyMeters: Double,
	val observedAt: Long,
	val precision: PhoneLocationPrecision,
)

/** A bounded, non-persisting reading for consent previews and named-place editing. */
class PhoneContextPreview internal constructor(
	private val source: CurrentLocationSource,
) {
	constructor(context: Context) : this(FusedCurrentLocationSource(context.applicationContext))

	suspend fun currentLocation(precision: PhoneLocationPrecision): PhoneLocationPreview? =
		runCatching {
			val collected = source.current(precision) ?: return null
			val reduced =
				locationObservation(
					id = UUID.randomUUID().toString(),
					observedAt = collected.observedAt,
					reading = collected.reading,
					precision = precision,
					captureReason = "place_editor",
				).data
			PhoneLocationPreview(
				latitude = reduced["latitude"]!!.jsonPrimitive.content.toDouble(),
				longitude = reduced["longitude"]!!.jsonPrimitive.content.toDouble(),
				accuracyMeters = reduced["accuracyMeters"]!!.jsonPrimitive.content.toDouble(),
				observedAt = collected.observedAt,
				precision = precision,
			)
		}.getOrElse { error ->
			if (error is CancellationException) throw error
			null
		}
}

internal fun interface CurrentLocationSource {
	suspend fun current(precision: PhoneLocationPrecision): CollectedLocation?
}

private class FusedCurrentLocationSource(
	context: Context,
) : CurrentLocationSource {
	private val fused = LocationServices.getFusedLocationProviderClient(context)

	@SuppressLint("MissingPermission")
	override suspend fun current(precision: PhoneLocationPrecision): CollectedLocation? {
		val cancellation = CancellationTokenSource()
		val request =
			CurrentLocationRequest
				.Builder()
				.setPriority(
					if (precision == PhoneLocationPrecision.PRECISE) Priority.PRIORITY_HIGH_ACCURACY
					else Priority.PRIORITY_BALANCED_POWER_ACCURACY,
				)
				.setGranularity(
					if (precision == PhoneLocationPrecision.PRECISE) Granularity.GRANULARITY_FINE
					else Granularity.GRANULARITY_COARSE,
				)
				.setMaxUpdateAgeMillis(MAX_LOCATION_AGE_MS)
				.setDurationMillis(LOCATION_TIMEOUT_MS)
				.build()
		val location = fused.getCurrentLocation(request, cancellation.token).awaitResult(cancellation::cancel) ?: return null
		val now = System.currentTimeMillis().coerceAtLeast(1)
		val observed = location.time.takeIf { it > 0 && it <= now + 5 * 60_000 } ?: now
		return CollectedLocation(
			reading =
				PhoneLocationReading(
					latitude = location.latitude,
					longitude = location.longitude,
					accuracyMeters = location.accuracy.toDouble().coerceAtLeast(0.0),
					provider = location.provider?.take(80) ?: "fused",
					isMock = location.isMock,
					altitudeMeters = location.altitude.takeIf { location.hasAltitude() },
					speedMetersPerSecond = location.speed.toDouble().takeIf { location.hasSpeed() && it >= 0 },
					bearingDegrees = location.bearing.toDouble().takeIf { location.hasBearing() && it in 0.0..360.0 },
				),
			observedAt = observed,
		)
	}
}

internal class PhoneDeviceStateCollector(
	context: Context,
	private val access: PhoneContextAccess = PhoneContextAccess(context),
) {
	private val appContext = context.applicationContext

	@SuppressLint("MissingPermission")
	fun collect(bluetoothOverride: Pair<String, Boolean>? = null): PhoneContextObservation? {
		val state = access.state()
		if (!state.effective.deviceStateEnabled) return null
		return runCatching {
			val battery = appContext.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
			val level = battery?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
			val scale = battery?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
			val percentage = if (level >= 0 && scale > 0) (level * 100 / scale).coerceIn(0, 100) else null
			val status = battery?.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN)
			val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
			val powerSave = appContext.getSystemService(PowerManager::class.java)?.isPowerSaveMode == true
			val connectivity = appContext.getSystemService(ConnectivityManager::class.java)
			val capabilities = connectivity?.activeNetwork?.let(connectivity::getNetworkCapabilities)
			val networkType = phoneNetworkType(capabilities)
			val metered = connectivity?.isActiveNetworkMetered ?: false
			val validated = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true
			val audio = appContext.getSystemService(AudioManager::class.java)
			val outputDevices = audio?.getDevices(AudioManager.GET_DEVICES_OUTPUTS).orEmpty().toList()
			val headset = phoneHeadsetState(outputDevices.map(AudioDeviceInfo::getType).toSet())
			val bluetooth = approvedBluetoothStates(state.effective, outputDevices, bluetoothOverride)
			val observation =
				deviceStateObservation(
					id = UUID.randomUUID().toString(),
					observedAt = System.currentTimeMillis().coerceAtLeast(1),
					batteryPercent = percentage,
					charging = charging,
					powerSave = powerSave,
					networkType = networkType,
					metered = metered,
					validated = validated,
					headset = headset,
					bluetooth = bluetooth,
				)
			if (access.queueObservation(observation)) observation else null
		}.onFailure { access.recordError(it.message ?: "Android device-state collection failed") }.getOrNull()
	}

	@SuppressLint("MissingPermission")
	private fun approvedBluetoothStates(
		configuration: PhoneContextConfiguration,
		outputs: List<AudioDeviceInfo>,
		override: Pair<String, Boolean>?,
	): List<BluetoothDeviceState> {
		if (!configuration.bluetoothEnabled ||
			ContextCompat.checkSelfPermission(appContext, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED
		) return emptyList()
		val approved = configuration.approvedBluetoothDevices.associateBy(ApprovedBluetoothDevice::id)
		val manager = appContext.getSystemService(BluetoothManager::class.java) ?: return emptyList()
		val bonded = manager.adapter?.bondedDevices.orEmpty()
		val connectedIds = mutableSetOf<String>()
		for (output in outputs.filter { it.type in BLUETOOTH_AUDIO_TYPES }) {
			output.address.takeIf(String::isNotBlank)?.let { connectedIds += access.bluetoothIdentity(it) }
		}
		for (device in runCatching { manager.getConnectedDevices(BluetoothProfile.GATT) }.getOrDefault(emptyList())) {
			connectedIds += access.bluetoothIdentity(device.address)
		}
		override?.let { (providerId, connected) ->
			val id = access.bluetoothIdentity(providerId)
			if (connected) connectedIds += id else connectedIds -= id
		}
		return bonded.mapNotNull { device ->
			val id = access.bluetoothIdentity(device.address)
			val authorization = approved[id] ?: return@mapNotNull null
			BluetoothDeviceState(id, authorization.name, id in connectedIds)
		}.sortedBy(BluetoothDeviceState::name)
	}
}

internal fun phoneNetworkType(capabilities: NetworkCapabilities?): PhoneNetworkType =
	when {
		capabilities == null -> PhoneNetworkType.NONE
		capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> PhoneNetworkType.VPN
		capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> PhoneNetworkType.WIFI
		capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> PhoneNetworkType.CELLULAR
		capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> PhoneNetworkType.ETHERNET
		else -> PhoneNetworkType.OTHER
	}

internal fun phoneHeadsetState(deviceTypes: Set<Int>): PhoneHeadsetState {
	val families =
		buildSet {
			if (deviceTypes.any { it in WIRED_AUDIO_TYPES }) add(PhoneHeadsetState.WIRED)
			if (deviceTypes.any { it in BLUETOOTH_AUDIO_TYPES }) add(PhoneHeadsetState.BLUETOOTH)
			if (deviceTypes.any { it in USB_AUDIO_TYPES }) add(PhoneHeadsetState.USB)
		}
	return when (families.size) {
		0 -> PhoneHeadsetState.NONE
		1 -> families.single()
		else -> PhoneHeadsetState.MULTIPLE
	}
}

internal fun phoneActivity(detectedActivityType: Int): PhoneActivity =
	when (detectedActivityType) {
		com.google.android.gms.location.DetectedActivity.STILL -> PhoneActivity.STATIONARY
		com.google.android.gms.location.DetectedActivity.WALKING,
		com.google.android.gms.location.DetectedActivity.ON_FOOT,
		-> PhoneActivity.WALKING
		com.google.android.gms.location.DetectedActivity.RUNNING -> PhoneActivity.RUNNING
		com.google.android.gms.location.DetectedActivity.ON_BICYCLE -> PhoneActivity.CYCLING
		com.google.android.gms.location.DetectedActivity.IN_VEHICLE -> PhoneActivity.DRIVING
		else -> PhoneActivity.UNKNOWN
	}

internal suspend fun <T> Task<T>.awaitResult(onCancel: () -> Unit = {}): T =
	suspendCancellableCoroutine { continuation ->
		continuation.invokeOnCancellation { onCancel() }
		addOnSuccessListener { value -> if (continuation.isActive) continuation.resume(value) }
		addOnFailureListener { error -> if (continuation.isActive) continuation.resumeWithException(error) }
		addOnCanceledListener { continuation.cancel() }
	}

private val WIRED_AUDIO_TYPES =
	setOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_LINE_ANALOG)
private val BLUETOOTH_AUDIO_TYPES =
	setOf(
		AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
		AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
		AudioDeviceInfo.TYPE_BLE_HEADSET,
		AudioDeviceInfo.TYPE_BLE_SPEAKER,
		AudioDeviceInfo.TYPE_HEARING_AID,
	)
private val USB_AUDIO_TYPES =
	setOf(AudioDeviceInfo.TYPE_USB_ACCESSORY, AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_HEADSET)
private const val MAX_LOCATION_AGE_MS = 2 * 60_000L
private const val LOCATION_TIMEOUT_MS = 20_000L
private const val LOCATION_SOURCE_TIMEOUT_MS = 25_000L
