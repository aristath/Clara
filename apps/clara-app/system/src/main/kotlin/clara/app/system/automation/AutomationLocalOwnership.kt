package clara.app.system.automation

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

data class AutomationLocalPendingChange(
	val idemKey: String,
	val operation: String,
	val payload: JsonObject,
)

data class AutomationLocalRelease(
	val ruleId: String,
	val grantId: String,
)

data class AutomationLocalOwnershipPlan(
	val claims: List<AutomationRule>,
	val releases: List<AutomationLocalRelease>,
	val discardIdemKeys: List<String>,
) {
	val changed: Boolean get() = claims.isNotEmpty() || releases.isNotEmpty() || discardIdemKeys.isNotEmpty()
}

private val LOCAL_TRIGGER_KINDS =
	setOf(
		AutomationTriggerKind.TIME,
		AutomationTriggerKind.CALENDAR,
		AutomationTriggerKind.TODO,
		AutomationTriggerKind.NOTIFICATION,
		AutomationTriggerKind.LOCATION,
		AutomationTriggerKind.ACTIVITY,
		AutomationTriggerKind.CHARGING,
		AutomationTriggerKind.CONNECTIVITY,
		AutomationTriggerKind.HEALTH,
	)
private val LOCAL_PHONE_COMMANDS =
	setOf("alarm_set", "timer_start", "flashlight_set", "volume_adjust", "media_control")

/** Exact Android parity with Core's delegation policy. */
fun AutomationRule.isLocallyExecutable(): Boolean {
	if (
		!enabled ||
		archived ||
		scope != AutomationScope.DEVICE ||
		authority != AutomationAuthority.EXECUTION ||
		trigger.kind !in LOCAL_TRIGGER_KINDS
	) {
		return false
	}
	if (trigger.kind == AutomationTriggerKind.TODO && trigger.value.string("event") != "due") return false
	if (trigger.kind == AutomationTriggerKind.CALENDAR && trigger.value.string("event") != "starting") return false
	if (action.kind == AutomationActionKind.NOTIFY) return true
	return action.kind == AutomationActionKind.PHONE_COMMAND && action.value.string("commandKind") in LOCAL_PHONE_COMMANDS
}

/**
 * Plans ownership changes from a freshly verified mirror. A queued claim is
 * useful only for the exact current revision. A mirrored grant, never a local
 * outbox row or write acknowledgement, is the authority to execute offline.
 */
fun planAutomationLocalOwnership(
	rules: Collection<AutomationRule>,
	pending: Collection<AutomationLocalPendingChange>,
): AutomationLocalOwnershipPlan {
	val byId = rules.associateBy(AutomationRule::id)
	val validClaims = mutableSetOf<Pair<String, Long>>()
	val validReleases = mutableSetOf<Pair<String, String>>()
	val discard = linkedSetOf<String>()

	for (change in pending) {
		when (change.operation) {
			AutomationRepository.OP_LOCAL_CLAIM -> {
				val ruleId = change.payload.string("id")
				val revision = change.payload["expected_revision"]?.jsonPrimitive?.longOrNull
				val rule = ruleId?.let(byId::get)
				if (
					rule == null ||
					revision == null ||
					rule.revision != revision ||
					!rule.isLocallyExecutable() ||
					rule.localExecution != null
				) {
					discard += change.idemKey
				} else {
					validClaims += rule.id to rule.revision
				}
			}

			AutomationRepository.OP_LOCAL_RELEASE -> {
				val ruleId = change.payload.string("id")
				val grantId = change.payload.string("grant_id")
				val grant = ruleId?.let(byId::get)?.localExecution
				if (ruleId == null || grantId == null || grant?.id != grantId) {
					discard += change.idemKey
				} else {
					validReleases += ruleId to grantId
				}
			}
		}
	}

	val claims = mutableListOf<AutomationRule>()
	val releases = mutableListOf<AutomationLocalRelease>()
	for (rule in rules.sortedBy(AutomationRule::id)) {
		val grant = rule.localExecution
		if (rule.isLocallyExecutable()) {
			if (grant == null && rule.id to rule.revision !in validClaims) claims += rule
		} else if (grant != null && rule.id to grant.id !in validReleases) {
			releases += AutomationLocalRelease(rule.id, grant.id)
		}
	}
	return AutomationLocalOwnershipPlan(claims, releases, discard.toList())
}

private fun JsonObject.string(key: String): String? =
	(this[key] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull?.trim()?.takeIf(String::isNotEmpty)
