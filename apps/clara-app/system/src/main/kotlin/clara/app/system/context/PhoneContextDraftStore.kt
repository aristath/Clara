package clara.app.system.context

import android.content.Context
import clara.app.system.security.SensitiveDraftStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** Encrypted, process- and upgrade-safe storage for unfinished phone-context authority edits. */
class PhoneContextDraftStore(
	context: Context,
) {
	private val encrypted = SensitiveDraftStore(context.applicationContext)

	fun loadConfiguration(): Result<PhoneContextConfiguration?> =
		encrypted.loadResult(CONFIGURATION_KEY).mapCatching { stored -> stored?.let(::decodePhoneContextDraft) }

	fun saveConfiguration(configuration: PhoneContextConfiguration): Boolean =
		runCatching { encrypted.save(CONFIGURATION_KEY, encodePhoneContextDraft(configuration)) }.isSuccess

	fun clearConfiguration(): Boolean = runCatching { encrypted.save(CONFIGURATION_KEY, null) }.isSuccess

	companion object {
		internal const val CONFIGURATION_KEY = "phone-access:context-configuration:v1"
	}
}

internal fun encodePhoneContextDraft(configuration: PhoneContextConfiguration): String =
	buildJsonObject {
		put("schemaVersion", 1)
		put("configuration", configuration.toPayload())
	}.toString()

internal fun decodePhoneContextDraft(stored: String): PhoneContextConfiguration {
	val root = Json.parseToJsonElement(stored).jsonObject
	require(root["schemaVersion"]?.jsonPrimitive?.intOrNull == 1) { "Unsupported phone-context draft version" }
	val payload = root["configuration"]?.jsonObject ?: error("Phone-context draft configuration is missing")
	val required =
		setOf(
			"locationMode",
			"precision",
			"activityEnabled",
			"deviceStateEnabled",
			"bluetoothEnabled",
			"approvedBluetoothDevices",
			"retentionDays",
			"sampleIntervalMinutes",
		)
	require(payload.keys.containsAll(required)) { "Phone-context draft is incomplete" }
	require(payload["locationMode"]?.jsonPrimitive?.content in PhoneLocationMode.entries.map(PhoneLocationMode::wireName)) {
		"Phone-context location mode is invalid"
	}
	require(payload["precision"]?.jsonPrimitive?.content in PhoneLocationPrecision.entries.map(PhoneLocationPrecision::wireName)) {
		"Phone-context precision is invalid"
	}
	for (field in listOf("activityEnabled", "deviceStateEnabled", "bluetoothEnabled")) {
		require(payload[field]?.jsonPrimitive?.booleanOrNull != null) { "Phone-context $field is invalid" }
	}
	require(payload["retentionDays"]?.jsonPrimitive?.intOrNull != null) { "Phone-context retention is invalid" }
	require(payload["sampleIntervalMinutes"]?.jsonPrimitive?.intOrNull != null) { "Phone-context interval is invalid" }
	payload["approvedBluetoothDevices"]!!.jsonArray.forEach { value ->
		val device = value.jsonObject
		require(device["id"]?.jsonPrimitive?.content != null && device["name"]?.jsonPrimitive?.content != null) {
			"Phone-context Bluetooth device is invalid"
		}
	}
	return phoneContextConfiguration(payload)
}
