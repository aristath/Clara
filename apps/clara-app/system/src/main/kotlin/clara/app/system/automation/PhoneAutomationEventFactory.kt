package clara.app.system.automation

import clara.app.system.context.PhoneActivityTransition
import clara.app.system.context.PhoneContextKind
import clara.app.system.context.PhoneContextObservation
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.UUID

data class PhoneDeviceStateAutomationEvents(
	val charging: PhoneAutomationEvent,
	val connectivity: PhoneAutomationEvent,
)

/** Pure normalization from approved Android observations to Core trigger events. */
object PhoneAutomationEventFactory {
	fun notification(
		source: JsonObject,
		lifecycle: String,
		postedAt: Long,
		observedAt: Long,
		retentionDays: Int,
	): PhoneAutomationEvent {
		val recordId = source.requiredString("id")
		val event = if (lifecycle == "posted") "posted" else "updated"
		val occurredAt = if (event == "posted") postedAt else observedAt
		return PhoneAutomationEvent(
			id = derivedEventId(recordId, "$event:$observedAt:${source.toString().sha256()}"),
			kind = PhoneAutomationEventKind.NOTIFICATION,
			occurredAt = occurredAt,
			observedAt = observedAt,
			payload = notificationPayload(source, event),
			retentionDays = retentionDays,
		)
	}

	fun notificationRemoved(
		source: JsonObject,
		removedAt: Long,
		reason: String,
		retentionDays: Int,
	): PhoneAutomationEvent {
		val recordId = source.requiredString("id")
		return PhoneAutomationEvent(
			id = derivedEventId(recordId, "removed:$removedAt:$reason"),
			kind = PhoneAutomationEventKind.NOTIFICATION,
			occurredAt = removedAt,
			observedAt = removedAt,
			payload = notificationPayload(source, "removed", reason),
			retentionDays = retentionDays,
		)
	}

	fun context(
		observation: PhoneContextObservation,
		retentionDays: Int,
	): PhoneAutomationEvent? =
		when (observation.kind) {
			PhoneContextKind.GEOFENCE ->
				PhoneAutomationEvent(
					id = observation.id,
					kind = PhoneAutomationEventKind.LOCATION,
					occurredAt = observation.observedAt,
					observedAt = observation.observedAt,
					payload = observation.data,
					retentionDays = retentionDays,
				)
			PhoneContextKind.ACTIVITY -> {
				val transition = observation.data["transition"]?.jsonPrimitive?.contentOrNull
				if (transition != PhoneActivityTransition.ENTER.wireName && transition != PhoneActivityTransition.EXIT.wireName) return null
				PhoneAutomationEvent(
					id = observation.id,
					kind = PhoneAutomationEventKind.ACTIVITY,
					occurredAt = observation.observedAt,
					observedAt = observation.observedAt,
					payload = observation.data,
					retentionDays = retentionDays,
				)
			}
			PhoneContextKind.LOCATION,
			PhoneContextKind.DEVICE_STATE,
			-> null
		}

	fun deviceState(
		observation: PhoneContextObservation,
		retentionDays: Int,
	): PhoneDeviceStateAutomationEvents {
		require(observation.kind == PhoneContextKind.DEVICE_STATE)
		val charging = observation.data["charging"]?.jsonPrimitive?.booleanOrNull ?: false
		val battery = observation.data["batteryPercent"]?.jsonPrimitive?.intOrNull
		val network = observation.data["network"]?.jsonObject ?: JsonObject(emptyMap())
		val networkType = network["type"]?.jsonPrimitive?.contentOrNull ?: "none"
		val validated = network["validated"]?.jsonPrimitive?.booleanOrNull == true
		val online = networkType != "none" && validated
		return PhoneDeviceStateAutomationEvents(
			charging =
				PhoneAutomationEvent(
					id = derivedEventId(observation.id, "charging"),
					kind = PhoneAutomationEventKind.CHARGING,
					occurredAt = observation.observedAt,
					observedAt = observation.observedAt,
					payload = JsonObject(
						buildMap {
							put("state", JsonPrimitive(if (charging) "connected" else "disconnected"))
							battery?.let { put("batteryPercent", JsonPrimitive(it)) }
						},
					),
					retentionDays = retentionDays,
				),
			connectivity =
				PhoneAutomationEvent(
					id = derivedEventId(observation.id, "connectivity"),
					kind = PhoneAutomationEventKind.CONNECTIVITY,
					occurredAt = observation.observedAt,
					observedAt = observation.observedAt,
					payload = JsonObject(
						mapOf(
							"state" to JsonPrimitive(if (online) "online" else "offline"),
							"networkType" to JsonPrimitive(networkType),
						),
					),
					retentionDays = retentionDays,
				),
		)
	}

	fun health(
		batchId: String,
		record: JsonObject,
		event: String,
		observedAt: Long,
		retentionDays: Int,
	): PhoneAutomationEvent {
		require(event == "created" || event == "updated")
		val recordType = record.requiredString("recordType")
		val recordId = record.requiredString("recordId")
		val occurredAt = record["lastModifiedAt"]?.jsonPrimitive?.contentOrNull?.toLongOrNull()?.takeIf { it in 0..observedAt } ?: observedAt
		val eventRecord = boundedHealthRecord(record)
		return PhoneAutomationEvent(
			id = derivedEventId(batchId, "$event:$recordType:$recordId:$observedAt"),
			kind = PhoneAutomationEventKind.HEALTH,
			occurredAt = occurredAt,
			observedAt = observedAt,
			payload = JsonObject(
				mapOf(
					"event" to JsonPrimitive(event),
					"recordType" to JsonPrimitive(recordType),
					"recordId" to JsonPrimitive(recordId),
					"record" to eventRecord,
				),
			),
			retentionDays = retentionDays,
			subject = recordType,
		)
	}

	private fun boundedHealthRecord(record: JsonObject): JsonObject {
		if (record.toString().toByteArray(Charsets.UTF_8).size <= MAX_HEALTH_EVENT_RECORD_BYTES) return record
		return JsonObject(
			buildMap {
				for (key in HEALTH_METADATA_FIELDS) record[key]?.let { put(key, it) }
				put("contentTruncated", JsonPrimitive(true))
			},
		)
	}

	private fun JsonObject.requiredString(key: String): String =
		get(key)?.jsonPrimitive?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
			?: error("Automation event $key is unavailable")

	private fun notificationPayload(
		source: JsonObject,
		event: String,
		removalReason: String? = null,
	): JsonObject =
		JsonObject(
			buildMap {
				for (key in NOTIFICATION_FIELDS) source[key]?.let { put(key, it) }
				put("event", JsonPrimitive(event))
				removalReason?.let { put("removalReason", JsonPrimitive(it)) }
			},
		)

	private fun derivedEventId(
		sourceId: String,
		discriminator: String,
	): String {
		require(PhoneAutomationEvent.UUID.matches(sourceId)) { "Automation event source ID is invalid" }
		val bytes = MessageDigest.getInstance("SHA-256").digest("$sourceId\n$discriminator".toByteArray()).copyOf(16)
		bytes[6] = (bytes[6].toInt() and 0x0f or 0x50).toByte()
		bytes[8] = (bytes[8].toInt() and 0x3f or 0x80).toByte()
		val buffer = ByteBuffer.wrap(bytes)
		return UUID(buffer.long, buffer.long).toString()
	}

	private fun String.sha256(): String =
		MessageDigest.getInstance("SHA-256").digest(toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

	private val NOTIFICATION_FIELDS =
		listOf(
			"id",
			"packageName",
			"appName",
			"channelId",
			"category",
			"title",
			"text",
			"bigText",
			"subText",
			"conversationTitle",
			"postedAt",
			"groupKey",
			"ongoing",
		)

	private val HEALTH_METADATA_FIELDS =
		listOf(
			"schemaVersion",
			"recordId",
			"recordType",
			"dataOriginPackage",
			"clientRecordId",
			"clientRecordVersion",
			"recordingMethod",
			"lastModifiedAt",
			"observedAt",
			"time",
			"startTime",
			"endTime",
		)

	private const val MAX_HEALTH_EVENT_RECORD_BYTES = 192 * 1_024
}
