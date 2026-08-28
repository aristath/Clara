package clara.app.system.automation

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class PhoneAutomationEventKind(
	val wireValue: String,
) {
	NOTIFICATION("notification"),
	LOCATION("location"),
	ACTIVITY("activity"),
	CHARGING("charging"),
	CONNECTIVITY("connectivity"),
	HEALTH("health"),
}

/**
 * One immutable phone observation that may trigger a device-scoped Core rule.
 * The phone supplies only observed data; authenticated device identity,
 * provenance policy, sensitivity, and deletion category are injected by Core.
 */
data class PhoneAutomationEvent(
	val id: String,
	val kind: PhoneAutomationEventKind,
	val occurredAt: Long,
	val observedAt: Long,
	val payload: JsonObject,
	val lineageRuleIds: List<String> = emptyList(),
	val retentionDays: Int,
	/** Local-only deletion scope finer than the Core observation category. */
	val subject: String? = null,
) {
	init {
		require(UUID.matches(id)) { "Automation event ID must be a lowercase UUID" }
		require(occurredAt >= 0) { "Automation event time must not be negative" }
		require(observedAt >= occurredAt) { "Automation event observation cannot precede the event" }
		require(retentionDays in 1..MAX_RETENTION_DAYS) { "Automation event retention is invalid" }
		require(lineageRuleIds.size <= MAX_LINEAGE_DEPTH) { "Automation event lineage is too deep" }
		require(lineageRuleIds.all(UUID::matches) && lineageRuleIds.distinct().size == lineageRuleIds.size) {
			"Automation event lineage is invalid"
		}
		require(subject == null || subject == subject.trim() && subject.isNotEmpty() && subject.length <= 100 && subject.none(::invalidControl)) {
			"Automation event subject is invalid"
		}
		require(wirePayload().toString().toByteArray(Charsets.UTF_8).size <= MAX_EVENT_BYTES) {
			"Automation event payload is too large"
		}
	}

	fun wirePayload(): JsonObject =
		buildJsonObject {
			put("id", id)
			put("kind", kind.wireValue)
			put("occurred_at", occurredAt)
			put("observed_at", observedAt)
			put("payload", payload)
			if (lineageRuleIds.isNotEmpty()) {
				put("lineage_rule_ids", JsonArray(lineageRuleIds.map(::JsonPrimitive)))
			}
			put("retention_days", retentionDays)
		}

	companion object {
		const val MAX_EVENT_BYTES = 256 * 1_024
		const val MAX_RETENTION_DAYS = 3_650
		const val MAX_LINEAGE_DEPTH = 8
		val UUID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
	}
}

private fun invalidControl(character: Char): Boolean = character.code == 0x7f || character.code < 0x20
