package clara.app.system.automation

import clara.pipe.core.canonical.canonicalJsonLoose
import clara.pipe.core.canonical.sha256Hex
import clara.pipe.core.canonical.toCValue
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.UUID

data class AutomationLocalEvent(
	val id: String,
	val kind: AutomationTriggerKind,
	val occurredAt: Long,
	val payload: JsonObject,
	val lineageRuleIds: List<String> = emptyList(),
	val targetRuleId: String? = null,
)

fun PhoneAutomationEvent.toLocalAutomationEvent(): AutomationLocalEvent =
	AutomationLocalEvent(
		id = id,
		kind = AutomationTriggerKind.entries.first { it.wireValue == kind.wireValue },
		occurredAt = occurredAt,
		payload = payload,
		lineageRuleIds = lineageRuleIds,
	)

/** Recompute Core's canonical grant digest before any local action is permitted. */
fun AutomationRule.hasVerifiedLocalGrant(devicePubkey: String): Boolean {
	val grant = localExecution ?: return false
	if (grant.ruleRevision != revision || !isLocallyExecutable()) return false
	return grant.ruleDigest == automationLocalRuleDigest(this, devicePubkey)
}

fun automationLocalRuleDigest(
	rule: AutomationRule,
	devicePubkey: String,
): String {
	val digestInput =
		buildJsonObject {
			put("id", rule.id)
			put("revision", rule.revision)
			put("devicePubkey", devicePubkey)
			put("trigger", rule.trigger.value)
			put("action", rule.action.value)
			put("authority", rule.authority.wireValue)
			put("cooldownMs", rule.cooldownMs)
			put("retentionDays", rule.retentionDays)
		}
	return sha256Hex(canonicalJsonLoose(toCValue(digestInput)))
}

fun AutomationRule.matchesLocalEvent(event: AutomationLocalEvent): Boolean {
	if (trigger.kind != event.kind || id in event.lineageRuleIds || event.targetRuleId?.let { it != id } == true) return false
	val expected = trigger.value
	val actual = event.payload
	return when (event.kind) {
		AutomationTriggerKind.TIME -> true
		AutomationTriggerKind.CALENDAR ->
			equalsText(actual["event"], expected["event"]) &&
				leadTimeMatches(expected["minutesBefore"], actual["minutesBefore"]) &&
				optionalListMatches(expected["calendarIds"], actual["calendarId"]) &&
				optionalQueryMatches(expected["query"], actual)
		AutomationTriggerKind.TODO ->
			equalsText(actual["event"], expected["event"]) &&
				leadTimeMatches(expected["minutesBefore"], actual["minutesBefore"]) &&
				(expected["todoId"] == null || expected["todoId"] == actual["todoId"]) &&
				optionalListOverlaps(expected["tags"], actual["tags"])
		AutomationTriggerKind.NOTIFICATION ->
			equalsText(actual["event"], expected["event"]) &&
				optionalListMatches(expected["packageNames"], actual["packageName"]) &&
				optionalListMatches(expected["channelIds"], actual["channelId"]) &&
				optionalListMatches(expected["categories"], actual["category"]) &&
				optionalQueryMatches(expected["query"], actual)
		AutomationTriggerKind.LOCATION ->
			equalsText(actual["transition"], expected["transition"]) && equalsText(actual["placeId"], expected["placeId"])
		AutomationTriggerKind.ACTIVITY ->
			equalsText(actual["transition"], expected["transition"]) &&
				optionalListMatches(expected["activities"], actual["activity"])
		AutomationTriggerKind.CHARGING -> {
			val threshold = expected["batteryPercent"]?.jsonPrimitive?.doubleOrNull
			val battery = actual["batteryPercent"]?.jsonPrimitive?.doubleOrNull
			equalsText(actual["state"], expected["state"]) && (threshold == null || battery != null && battery <= threshold)
		}
		AutomationTriggerKind.CONNECTIVITY ->
			equalsText(actual["state"], expected["state"]) &&
				optionalListMatches(expected["networkTypes"], actual["networkType"])
		AutomationTriggerKind.HEALTH ->
			equalsText(actual["event"], expected["event"]) &&
				optionalListMatches(expected["recordTypes"], actual["recordType"])
		AutomationTriggerKind.CLARA -> optionalListMatches(expected["eventTypes"], actual["eventType"] ?: actual["type"])
	}
}

fun localAutomationRunId(
	grantId: String,
	triggerEventId: String,
): String {
	val bytes = MessageDigest.getInstance("SHA-256").digest("clara-local-run-v1\n$grantId\n$triggerEventId".toByteArray()).copyOf(16)
	bytes[6] = (bytes[6].toInt() and 0x0f or 0x50).toByte()
	bytes[8] = (bytes[8].toInt() and 0x3f or 0x80).toByte()
	val value = ByteBuffer.wrap(bytes)
	return UUID(value.long, value.long).toString()
}

/** The event identity Core stores after authenticating a local-run report. */
fun coreAutomationTriggerEventId(
	kind: AutomationTriggerKind,
	sourceEventId: String,
	devicePubkey: String,
): String =
	if (kind in PHONE_TRIGGER_KINDS) {
		"phone:${sha256Hex(devicePubkey)}:$sourceEventId"
	} else {
		sourceEventId
	}

fun renderLocalAutomationText(
	template: String,
	ruleName: String,
	event: AutomationLocalEvent,
): String =
	TEMPLATE_FIELD.replace(template) { match ->
		templateValue(match.groupValues[1], ruleName, event) ?: match.value
	}.take(MAX_RENDERED_TEXT)

private fun templateValue(
	path: String,
	ruleName: String,
	event: AutomationLocalEvent,
): String? {
	if (path == "rule.name") return ruleName
	if (path == "event.occurredAt") return event.occurredAt.toString()
	val payloadPath = if (path.startsWith("event.")) path.removePrefix("event.") else path
	var current: JsonElement = event.payload
	for (segment in payloadPath.split('.')) {
		current = (current as? JsonObject)?.get(segment) ?: return null
	}
	return when (current) {
		JsonNull -> ""
		is JsonPrimitive -> current.contentOrNull
		is JsonArray ->
			current.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.takeIf { it.size == current.size }?.joinToString(", ")
		else -> null
	}
}

private fun optionalQueryMatches(
	query: JsonElement?,
	payload: JsonObject,
): Boolean {
	val needle = (query as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim().orEmpty()
	return needle.isEmpty() || payload.toString().lowercase().contains(needle.lowercase())
}

private fun optionalListMatches(
	list: JsonElement?,
	value: JsonElement?,
): Boolean {
	val entries = (list as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
	if (entries.isEmpty()) return true
	val needle = (value as? JsonPrimitive)?.contentOrNull ?: return false
	return entries.any { it.equals(needle, ignoreCase = true) }
}

private fun optionalListOverlaps(
	list: JsonElement?,
	values: JsonElement?,
): Boolean {
	val expected = (list as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
	if (expected.isEmpty()) return true
	val actual = (values as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
	return expected.any { candidate -> actual.any { it.equals(candidate, ignoreCase = true) } }
}

private fun leadTimeMatches(
	expected: JsonElement?,
	actual: JsonElement?,
): Boolean {
	val expectedValue = (expected as? JsonPrimitive)?.longOrNull ?: 0L
	val actualValue = (actual as? JsonPrimitive)?.longOrNull ?: 0L
	return expectedValue == actualValue
}

private fun equalsText(
	left: JsonElement?,
	right: JsonElement?,
): Boolean {
	val a = (left as? JsonPrimitive)?.contentOrNull ?: return false
	val b = (right as? JsonPrimitive)?.contentOrNull ?: return false
	return a.equals(b, ignoreCase = true)
}

private val TEMPLATE_FIELD = Regex("\\{\\{\\s*([A-Za-z0-9_.-]{1,100})\\s*\\}\\}")
private const val MAX_RENDERED_TEXT = 8_000
private val PHONE_TRIGGER_KINDS =
	setOf(
		AutomationTriggerKind.NOTIFICATION,
		AutomationTriggerKind.LOCATION,
		AutomationTriggerKind.ACTIVITY,
		AutomationTriggerKind.CHARGING,
		AutomationTriggerKind.CONNECTIVITY,
		AutomationTriggerKind.HEALTH,
	)
