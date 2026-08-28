package clara.app.system.automation

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

enum class AutomationScope(
	val wireValue: String,
) {
	GLOBAL("global"),
	DEVICE("device"),
}

enum class AutomationAuthority(
	val wireValue: String,
) {
	OBSERVATION("observation"),
	RECOMMENDATION("recommendation"),
	PREPARATION("preparation"),
	CONFIRMATION("confirmation"),
	EXECUTION("execution"),
}

enum class AutomationTriggerKind(
	val wireValue: String,
) {
	TIME("time"),
	CALENDAR("calendar"),
	TODO("todo"),
	NOTIFICATION("notification"),
	LOCATION("location"),
	ACTIVITY("activity"),
	CHARGING("charging"),
	CONNECTIVITY("connectivity"),
	HEALTH("health"),
	CLARA("clara"),
}

enum class AutomationActionKind(
	val wireValue: String,
) {
	RECORD("record"),
	NOTIFY("notify"),
	TODO_CREATE("todo_create"),
	ASK_CLARA("ask_clara"),
	PHONE_COMMAND("phone_command"),
}

enum class AutomationRunStatus(
	val wireValue: String,
) {
	OBSERVED("observed"),
	RECOMMENDED("recommended"),
	PREPARED("prepared"),
	PENDING_CONFIRMATION("pending_confirmation"),
	PENDING_EXECUTION("pending_execution"),
	EXECUTED("executed"),
	DENIED("denied"),
	SKIPPED("skipped"),
	FAILED("failed"),
	CANCELLED("cancelled"),
}

data class AutomationTrigger(
	val kind: AutomationTriggerKind,
	val value: JsonObject,
)

data class AutomationAction(
	val kind: AutomationActionKind,
	/** Core-normalized immutable action shape. */
	val value: JsonObject,
) {
	/** Convert Core's normalized phone-command snapshot back to the rule-write shape. */
	fun mutationValue(): JsonObject {
		if (kind != AutomationActionKind.PHONE_COMMAND) return value
		val commandKind = value.string("commandKind") ?: error("Phone command kind is unavailable")
		val payload = value["payload"] as? JsonObject ?: error("Phone command payload is unavailable")
		return JsonObject(
			mapOf(
				"kind" to JsonPrimitive(AutomationActionKind.PHONE_COMMAND.wireValue),
				"request" to JsonObject(mapOf("kind" to JsonPrimitive(commandKind)) + payload.camelized()),
			),
		)
	}
}

data class AutomationLocalGrant(
	val id: String,
	val ruleRevision: Long,
	val ruleDigest: String,
	val issuedAt: Long,
)

private fun JsonElement.camelized(): JsonElement =
	when (this) {
		is JsonArray -> JsonArray(map(JsonElement::camelized))
		is JsonObject -> camelized()
		else -> this
	}

private fun JsonObject.camelized(): JsonObject =
	JsonObject(
		entries.associate { (key, value) ->
			key.replace(SNAKE_SEGMENT) { match -> match.groupValues[1].uppercase() } to value.camelized()
		},
	)

data class AutomationRule(
	val id: String,
	val name: String,
	val enabled: Boolean,
	val scope: AutomationScope,
	val trigger: AutomationTrigger,
	val action: AutomationAction,
	val authority: AutomationAuthority,
	val cooldownMs: Long,
	val retentionDays: Int,
	val createdBy: String,
	val createdAt: Long,
	val updatedAt: Long,
	val revision: Long,
	val archivedAt: Long?,
	val lastFiredAt: Long?,
	val localExecution: AutomationLocalGrant?,
) {
	val archived: Boolean get() = archivedAt != null
}

data class AutomationRun(
	val id: String,
	val ruleId: String,
	val ruleName: String,
	val ruleRevision: Long,
	val scope: AutomationScope,
	val triggerEventId: String,
	val triggerKind: AutomationTriggerKind,
	val triggerPayload: JsonObject,
	val action: AutomationAction,
	val authority: AutomationAuthority,
	val status: AutomationRunStatus,
	val createdAt: Long,
	val completedAt: Long?,
	val result: JsonObject?,
	val error: String?,
) {
	val requiresDecision: Boolean
		get() = status == AutomationRunStatus.PREPARED || status == AutomationRunStatus.PENDING_CONFIRMATION

	val cancellable: Boolean
		get() = requiresDecision || status == AutomationRunStatus.PENDING_EXECUTION

	val terminal: Boolean get() = completedAt != null
}

fun parseAutomationRules(rows: Collection<JsonObject>): List<AutomationRule> =
	rows.mapNotNull(::parseAutomationRule).sortedWith(
		compareBy<AutomationRule> { it.archived }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name }.thenBy(AutomationRule::id),
	)

fun parseAutomationRuns(rows: Collection<JsonObject>): List<AutomationRun> =
	rows.mapNotNull(::parseAutomationRun).sortedWith(compareByDescending<AutomationRun> { it.createdAt }.thenByDescending { it.id })

fun parseAutomationRule(row: JsonObject): AutomationRule? =
	runCatching {
		val triggerValue = row.objectValue("trigger")
		val actionValue = row.objectValue("action")
		val localExecution = row.optionalObject("local_execution")?.toAutomationLocalGrant()
		val revision = row.long("revision", 1, Long.MAX_VALUE)
		require(localExecution == null || localExecution.ruleRevision == revision) {
			"local_execution does not match the rule revision"
		}
		AutomationRule(
			id = row.uuid("id"),
			name = row.requiredString("name", 160),
			enabled = row.requiredBoolean("enabled"),
			scope = row.enum("scope", AutomationScope.entries, AutomationScope::wireValue),
			trigger = AutomationTrigger(triggerValue.triggerKind(), triggerValue),
			action = AutomationAction(actionValue.actionKind(), actionValue),
			authority = row.enum("authority", AutomationAuthority.entries, AutomationAuthority::wireValue),
			cooldownMs = row.long("cooldown_ms", 0, 2_592_000_000),
			retentionDays = row.int("retention_days", 1, 3_650),
			createdBy = row.requiredString("created_by", 200),
			createdAt = row.long("created_at", 0, Long.MAX_VALUE),
			updatedAt = row.long("updated_at", 0, Long.MAX_VALUE),
			revision = revision,
			archivedAt = row.optionalLong("archived_at", 0, Long.MAX_VALUE),
			lastFiredAt = row.optionalLong("last_fired_at", 0, Long.MAX_VALUE),
			localExecution = localExecution,
		)
	}.getOrNull()

fun parseAutomationRun(row: JsonObject): AutomationRun? =
	runCatching {
		val actionValue = row.objectValue("action")
		AutomationRun(
			id = row.uuid("id"),
			ruleId = row.uuid("rule_id"),
			ruleName = row.requiredString("rule_name", 160),
			ruleRevision = row.long("rule_revision", 1, Long.MAX_VALUE),
			scope = row.enum("scope", AutomationScope.entries, AutomationScope::wireValue),
			triggerEventId = row.requiredString("trigger_event_id", 200),
			triggerKind = row.enum("trigger_kind", AutomationTriggerKind.entries, AutomationTriggerKind::wireValue),
			triggerPayload = row.objectValue("trigger_payload"),
			action = AutomationAction(actionValue.actionKind(), actionValue),
			authority = row.enum("authority", AutomationAuthority.entries, AutomationAuthority::wireValue),
			status = row.enum("status", AutomationRunStatus.entries, AutomationRunStatus::wireValue),
			createdAt = row.long("created_at", 0, Long.MAX_VALUE),
			completedAt = row.optionalLong("completed_at", 0, Long.MAX_VALUE),
			result = row.optionalObject("result"),
			error = row.optionalString("error", 1_000),
		)
	}.getOrNull()

fun parseAutomationRule(raw: String): AutomationRule? =
	runCatching { parseAutomationRule(Json.parseToJsonElement(raw) as JsonObject) }.getOrNull()

fun parseAutomationRun(raw: String): AutomationRun? =
	runCatching { parseAutomationRun(Json.parseToJsonElement(raw) as JsonObject) }.getOrNull()

private fun JsonObject.triggerKind(): AutomationTriggerKind =
	enum("kind", AutomationTriggerKind.entries, AutomationTriggerKind::wireValue)

private fun JsonObject.actionKind(): AutomationActionKind =
	enum("kind", AutomationActionKind.entries, AutomationActionKind::wireValue)

private fun JsonObject.toAutomationLocalGrant(): AutomationLocalGrant =
	AutomationLocalGrant(
		id = uuid("grant_id"),
		ruleRevision = long("rule_revision", 1, Long.MAX_VALUE),
		ruleDigest = requiredString("rule_digest", 64).lowercase().takeIf(RULE_DIGEST::matches)
			?: error("rule_digest is invalid"),
		issuedAt = long("issued_at", 0, Long.MAX_VALUE),
	)

private fun JsonObject.objectValue(key: String): JsonObject = this[key] as? JsonObject ?: error("$key is invalid")

private fun JsonObject.optionalObject(key: String): JsonObject? =
	when (val value = this[key]) {
		null,
		JsonNull,
		-> null
		is JsonObject -> value
		else -> error("$key is invalid")
	}

private fun JsonObject.requiredString(
	key: String,
	max: Int,
): String = string(key)?.takeIf { it.length <= max } ?: error("$key is invalid")

private fun JsonObject.optionalString(
	key: String,
	max: Int,
): String? =
	when (val value = this[key]) {
		null,
		JsonNull,
		-> null
		is JsonPrimitive -> value.contentOrNull?.takeIf { it.length <= max } ?: error("$key is invalid")
		else -> error("$key is invalid")
	}

private fun JsonObject.string(key: String): String? =
	(this[key] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.content?.trim()?.takeIf(String::isNotEmpty)

private fun JsonObject.requiredBoolean(key: String): Boolean =
	(this[key] as? JsonPrimitive)?.booleanOrNull ?: error("$key is invalid")

private fun JsonObject.long(
	key: String,
	min: Long,
	max: Long,
): Long = this[key]?.jsonPrimitive?.longOrNull?.takeIf { it in min..max } ?: error("$key is invalid")

private fun JsonObject.optionalLong(
	key: String,
	min: Long,
	max: Long,
): Long? =
	when (val value = this[key]) {
		null,
		JsonNull,
		-> null
		is JsonPrimitive -> value.longOrNull?.takeIf { it in min..max } ?: error("$key is invalid")
		else -> error("$key is invalid")
	}

private fun JsonObject.int(
	key: String,
	min: Int,
	max: Int,
): Int = this[key]?.jsonPrimitive?.intOrNull?.takeIf { it in min..max } ?: error("$key is invalid")

private fun JsonObject.uuid(key: String): String =
	requiredString(key, 36).lowercase().takeIf(UUID::matches) ?: error("$key is invalid")

private fun <T> JsonObject.enum(
	key: String,
	values: List<T>,
	wireValue: (T) -> String,
): T {
	val raw = string(key) ?: error("$key is invalid")
	return values.firstOrNull { wireValue(it) == raw } ?: error("$key is invalid")
}

private val UUID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
private val RULE_DIGEST = Regex("^[0-9a-f]{64}$")
private val SNAKE_SEGMENT = Regex("_([a-z])")
