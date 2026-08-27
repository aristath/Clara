package clara.app.system.context

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.math.BigDecimal
import java.math.RoundingMode
import java.security.MessageDigest

enum class PhoneLocationMode(
	val wireName: String,
) {
	OFF("off"),
	ON_DEMAND("on_demand"),
	BACKGROUND("background"),
	;

	companion object {
		fun fromWireName(value: String?): PhoneLocationMode = entries.firstOrNull { it.wireName == value } ?: OFF
	}
}

enum class PhoneLocationPrecision(
	val wireName: String,
) {
	APPROXIMATE("approximate"),
	PRECISE("precise"),
	;

	companion object {
		fun fromWireName(value: String?): PhoneLocationPrecision =
			entries.firstOrNull { it.wireName == value } ?: APPROXIMATE
	}
}

enum class PhoneContextKind(
	val wireName: String,
) {
	LOCATION("location"),
	GEOFENCE("geofence"),
	ACTIVITY("activity"),
	DEVICE_STATE("device_state"),
}

enum class PhoneActivity(
	val wireName: String,
) {
	STATIONARY("stationary"),
	WALKING("walking"),
	RUNNING("running"),
	CYCLING("cycling"),
	DRIVING("driving"),
	UNKNOWN("unknown"),
}

enum class PhoneActivityTransition(
	val wireName: String,
) {
	ENTER("enter"),
	EXIT("exit"),
	SAMPLE("sample"),
}

enum class PhoneGeofenceTransition(
	val wireName: String,
) {
	ENTER("enter"),
	EXIT("exit"),
	DWELL("dwell"),
}

enum class PhoneNetworkType(
	val wireName: String,
) {
	NONE("none"),
	WIFI("wifi"),
	CELLULAR("cellular"),
	ETHERNET("ethernet"),
	VPN("vpn"),
	OTHER("other"),
}

enum class PhoneHeadsetState(
	val wireName: String,
) {
	NONE("none"),
	WIRED("wired"),
	BLUETOOTH("bluetooth"),
	USB("usb"),
	MULTIPLE("multiple"),
}

data class ApprovedBluetoothDevice(
	val id: String,
	val name: String,
) {
	init {
		require(HASH_ID.matches(id)) { "Bluetooth identity must be a lowercase SHA-256 value" }
		require(name.isNotBlank() && name.length <= 200 && name.none(::invalidControl)) { "Bluetooth name is invalid" }
	}
}

data class PhoneContextConfiguration(
	val locationMode: PhoneLocationMode = PhoneLocationMode.OFF,
	val precision: PhoneLocationPrecision = PhoneLocationPrecision.APPROXIMATE,
	val activityEnabled: Boolean = false,
	val deviceStateEnabled: Boolean = false,
	val bluetoothEnabled: Boolean = false,
	val approvedBluetoothDevices: List<ApprovedBluetoothDevice> = emptyList(),
	val retentionDays: Int = 30,
	val sampleIntervalMinutes: Int = 30,
) {
	init {
		require(retentionDays in 1..365) { "Retention must be between 1 and 365 days" }
		require(sampleIntervalMinutes in SAMPLE_INTERVALS) { "Unsupported sampling interval" }
		require(!bluetoothEnabled || deviceStateEnabled) { "Bluetooth context requires device-state context" }
		require(bluetoothEnabled || approvedBluetoothDevices.isEmpty()) { "Bluetooth devices require Bluetooth context" }
		require(approvedBluetoothDevices.size <= 20) { "At most 20 Bluetooth devices can be approved" }
		require(approvedBluetoothDevices.map(ApprovedBluetoothDevice::id).distinct().size == approvedBluetoothDevices.size) {
			"Bluetooth identities must be unique"
		}
	}

	fun toPayload(): JsonObject =
		buildJsonObject {
			put("locationMode", locationMode.wireName)
			put("precision", precision.wireName)
			put("activityEnabled", activityEnabled)
			put("deviceStateEnabled", deviceStateEnabled)
			put("bluetoothEnabled", bluetoothEnabled)
			put(
				"approvedBluetoothDevices",
				JsonArray(
					approvedBluetoothDevices.map { device ->
						buildJsonObject {
							put("id", device.id)
							put("name", device.name.trim())
						}
					},
				),
			)
			put("retentionDays", retentionDays)
			put("sampleIntervalMinutes", sampleIntervalMinutes)
		}
}

internal fun phoneContextConfiguration(payload: JsonObject): PhoneContextConfiguration =
	PhoneContextConfiguration(
		locationMode = PhoneLocationMode.fromWireName(payload.string("locationMode")),
		precision = PhoneLocationPrecision.fromWireName(payload.string("precision")),
		activityEnabled = payload.boolean("activityEnabled"),
		deviceStateEnabled = payload.boolean("deviceStateEnabled"),
		bluetoothEnabled = payload.boolean("bluetoothEnabled"),
		approvedBluetoothDevices =
			payload["approvedBluetoothDevices"]?.jsonArray?.map { value ->
				val device = value.jsonObject
				ApprovedBluetoothDevice(
					id = requireNotNull(device.string("id")),
					name = requireNotNull(device.string("name")),
				)
			}.orEmpty(),
		retentionDays = payload["retentionDays"]?.jsonPrimitive?.intOrNull ?: 30,
		sampleIntervalMinutes = payload["sampleIntervalMinutes"]?.jsonPrimitive?.intOrNull ?: 30,
	)

data class PhoneContextObservation(
	val id: String,
	val kind: PhoneContextKind,
	val observedAt: Long,
	val provenance: String,
	val sensitivity: String,
	val data: JsonObject,
) {
	init {
		require(UUID.matches(id)) { "Observation ID must be a lowercase UUID" }
		require(observedAt > 0) { "Observation time must be positive" }
		require(provenance.isNotBlank() && provenance.length <= 80 && provenance.none(::invalidControl))
		require(sensitivity.isNotBlank() && sensitivity.length <= 40 && sensitivity.none(::invalidControl))
	}

	fun toPayload(): JsonObject =
		buildJsonObject {
			put("id", id)
			put("schemaVersion", 1)
			put("kind", kind.wireName)
			put("observedAt", observedAt)
			put("source", "android")
			put("provenance", provenance)
			put("sensitivity", sensitivity)
			put("data", data)
		}
}

data class PhoneLocationReading(
	val latitude: Double,
	val longitude: Double,
	val accuracyMeters: Double,
	val provider: String,
	val isMock: Boolean,
	val altitudeMeters: Double? = null,
	val speedMetersPerSecond: Double? = null,
	val bearingDegrees: Double? = null,
) {
	init {
		require(latitude.isFinite() && latitude in -90.0..90.0)
		require(longitude.isFinite() && longitude in -180.0..180.0)
		require(accuracyMeters.isFinite() && accuracyMeters in 0.0..100_000.0)
		require(provider.isNotBlank() && provider.length <= 80 && provider.none(::invalidControl))
		require(altitudeMeters == null || altitudeMeters.isFinite() && altitudeMeters in -20_000.0..100_000.0)
		require(speedMetersPerSecond == null || speedMetersPerSecond.isFinite() && speedMetersPerSecond in 0.0..1_000.0)
		require(bearingDegrees == null || bearingDegrees.isFinite() && bearingDegrees in 0.0..360.0)
	}
}

fun locationObservation(
	id: String,
	observedAt: Long,
	reading: PhoneLocationReading,
	precision: PhoneLocationPrecision,
	captureReason: String,
	provenance: String = "fused_location",
): PhoneContextObservation {
	require(captureReason in LOCATION_CAPTURE_REASONS)
	val latitude = if (precision == PhoneLocationPrecision.APPROXIMATE) reading.latitude.approximateCoordinate() else reading.latitude
	val longitude = if (precision == PhoneLocationPrecision.APPROXIMATE) reading.longitude.approximateCoordinate() else reading.longitude
	val data =
		buildJsonObject {
			put("latitude", latitude)
			put("longitude", longitude)
			put("accuracyMeters", if (precision == PhoneLocationPrecision.APPROXIMATE) maxOf(reading.accuracyMeters, 1_000.0) else reading.accuracyMeters)
			put("precision", precision.wireName)
			put("provider", reading.provider)
			put("isMock", reading.isMock)
			put("captureReason", captureReason)
			if (precision == PhoneLocationPrecision.PRECISE) {
				reading.altitudeMeters?.let { put("altitudeMeters", it) }
				reading.speedMetersPerSecond?.let { put("speedMetersPerSecond", it) }
				reading.bearingDegrees?.let { put("bearingDegrees", it) }
			}
		}
	return PhoneContextObservation(
		id = id,
		kind = PhoneContextKind.LOCATION,
		observedAt = observedAt,
		provenance = provenance,
		sensitivity = if (precision == PhoneLocationPrecision.PRECISE) "precise_location" else "approximate_location",
		data = data,
	)
}

fun geofenceObservation(
	id: String,
	observedAt: Long,
	placeId: String,
	transition: PhoneGeofenceTransition,
	reading: PhoneLocationReading? = null,
): PhoneContextObservation {
	require(UUID.matches(placeId))
	return PhoneContextObservation(
		id = id,
		kind = PhoneContextKind.GEOFENCE,
		observedAt = observedAt,
		provenance = "play_services_geofence",
		sensitivity = "precise_location",
		data =
			buildJsonObject {
				put("placeId", placeId)
				put("transition", transition.wireName)
				reading?.let {
					put("latitude", it.latitude)
					put("longitude", it.longitude)
					put("accuracyMeters", it.accuracyMeters)
				}
			},
	)
}

fun activityObservation(
	id: String,
	observedAt: Long,
	activity: PhoneActivity,
	confidence: Int?,
	transition: PhoneActivityTransition,
): PhoneContextObservation {
	require(confidence == null || confidence in 0..100)
	require((transition == PhoneActivityTransition.SAMPLE) == (confidence != null)) {
		"Only sampled activity readings carry provider confidence"
	}
	return PhoneContextObservation(
		id = id,
		kind = PhoneContextKind.ACTIVITY,
		observedAt = observedAt,
		provenance = "activity_recognition",
		sensitivity = "device_context",
		data =
			buildJsonObject {
				put("activity", activity.wireName)
				confidence?.let { put("confidence", it) }
				put("transition", transition.wireName)
			},
	)
}

data class BluetoothDeviceState(
	val id: String,
	val name: String,
	val connected: Boolean,
) {
	init {
		require(HASH_ID.matches(id))
		require(name.isNotBlank() && name.length <= 200 && name.none(::invalidControl))
	}
}

fun deviceStateObservation(
	id: String,
	observedAt: Long,
	batteryPercent: Int?,
	charging: Boolean,
	powerSave: Boolean,
	networkType: PhoneNetworkType,
	metered: Boolean,
	validated: Boolean,
	headset: PhoneHeadsetState,
	bluetooth: List<BluetoothDeviceState>,
): PhoneContextObservation {
	require(batteryPercent == null || batteryPercent in 0..100)
	require(bluetooth.size <= 20 && bluetooth.map(BluetoothDeviceState::id).distinct().size == bluetooth.size)
	return PhoneContextObservation(
		id = id,
		kind = PhoneContextKind.DEVICE_STATE,
		observedAt = observedAt,
		provenance = "android_system",
		sensitivity = "device_context",
		data =
			buildJsonObject {
				put("batteryPercent", batteryPercent?.let(::JsonPrimitive) ?: kotlinx.serialization.json.JsonNull)
				put("charging", charging)
				put("powerSave", powerSave)
				put(
					"network",
					buildJsonObject {
						put("type", networkType.wireName)
						put("metered", metered)
						put("validated", validated)
					},
				)
				put("headset", headset.wireName)
				put(
					"bluetooth",
					JsonArray(
						bluetooth.map { device ->
							buildJsonObject {
								put("id", device.id)
								put("name", device.name.trim())
								put("connected", device.connected)
							}
						},
					),
				)
			},
	)
}

/** Installation-scoped salt prevents a raw Bluetooth address from becoming a reusable global identifier. */
internal fun bluetoothDeviceId(
	salt: ByteArray,
	providerIdentity: String,
): String {
	require(salt.size >= 16)
	val normalized = providerIdentity.trim().uppercase()
	require(normalized.isNotBlank() && normalized.length <= 256 && normalized.none(::invalidControl))
	return MessageDigest.getInstance("SHA-256").digest(salt + normalized.toByteArray()).joinToString("") { "%02x".format(it) }
}

private fun Double.approximateCoordinate(): Double =
	BigDecimal.valueOf(this).setScale(APPROXIMATE_DECIMAL_PLACES, RoundingMode.HALF_UP).toDouble()

private fun invalidControl(character: Char): Boolean = character.code == 0x7f || character.code < 0x20

private fun JsonObject.string(key: String): String? =
	(this[key] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.trim()?.takeIf(String::isNotEmpty)

private fun JsonObject.boolean(key: String): Boolean = (this[key] as? JsonPrimitive)?.booleanOrNull ?: false

private val HASH_ID = Regex("^[0-9a-f]{64}$")
private val UUID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
private val SAMPLE_INTERVALS = setOf(15, 30, 60, 180, 360)
private val LOCATION_CAPTURE_REASONS = setOf("current_request", "background_sample", "place_editor", "geofence_transition")
private const val APPROXIMATE_DECIMAL_PLACES = 2
