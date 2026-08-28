package clara.app.system.automation

import kotlinx.serialization.json.JsonObject

enum class AutomationLocalRunStatus(
	val wireValue: String,
) {
	PENDING("pending"),
	EXECUTING("executing"),
	EXECUTED("executed"),
	FAILED("failed"),
	SKIPPED("skipped"),
}

data class AutomationLocalRunRecord(
	val runId: String,
	val grantId: String,
	val ruleId: String,
	val ruleRevision: Long,
	val ruleDigest: String,
	val ruleName: String,
	val triggerEventId: String,
	val triggerKind: AutomationTriggerKind,
	val occurredAt: Long,
	val triggerPayload: JsonObject,
	val action: AutomationAction,
	val status: AutomationLocalRunStatus,
	val startedAt: Long?,
	val completedAt: Long?,
	val result: JsonObject?,
	val error: String?,
	val reportIdemKey: String?,
	val reportedAt: Long?,
	val retentionUntil: Long,
)
