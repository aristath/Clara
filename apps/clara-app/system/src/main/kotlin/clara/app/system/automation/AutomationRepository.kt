package clara.app.system.automation

import clara.app.system.data.ClaraRepository
import clara.app.system.data.QueuedChange
import clara.app.system.data.QueuedChangeStatus
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.UUID

private val PHONE_TRIGGER_KINDS =
	setOf(
		AutomationTriggerKind.NOTIFICATION,
		AutomationTriggerKind.LOCATION,
		AutomationTriggerKind.ACTIVITY,
		AutomationTriggerKind.CHARGING,
		AutomationTriggerKind.CONNECTIVITY,
		AutomationTriggerKind.HEALTH,
	)
private val AUTO_EXECUTABLE_PHONE_COMMANDS =
	setOf("flashlight_set", "volume_adjust", "media_control")
private val UUID_PATTERN = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

private fun JsonObject.automationString(key: String): String? =
	(this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }

private fun JsonObject.wireKind(): String? = automationString("kind")

enum class AutomationChangePhase {
	QUEUED,
	RETRYING,
	FAILED,
}

enum class AutomationRunDecision(
	val operation: String,
) {
	APPROVE("automation.run.approve"),
	DENY("automation.run.deny"),
	CANCEL("automation.run.cancel"),
}

data class AutomationChange(
	val idemKey: String,
	val operation: String,
	val targetId: String,
	val phase: AutomationChangePhase,
	val attempts: Int,
	val error: String?,
)

data class AutomationRuleState(
	val rule: AutomationRule,
	val changes: List<AutomationChange>,
) {
	val editable: Boolean get() = changes.isEmpty()
	val hasFailure: Boolean get() = changes.any { it.phase == AutomationChangePhase.FAILED }
}

data class AutomationRunState(
	val run: AutomationRun,
	val decision: AutomationRunDecision?,
	val changes: List<AutomationChange>,
) {
	val deciding: Boolean get() = changes.any { it.phase != AutomationChangePhase.FAILED }
	val hasFailure: Boolean get() = changes.any { it.phase == AutomationChangePhase.FAILED }
}

data class AutomationSnapshot(
	val rules: List<AutomationRuleState>,
	val runs: List<AutomationRunState>,
	/** Malformed or stale changes that cannot be attached to a current entity. */
	val unattachedChanges: List<AutomationChange>,
)

data class AutomationRuleDraft(
	val name: String,
	val enabled: Boolean,
	val scope: AutomationScope,
	val trigger: AutomationTrigger,
	val action: AutomationAction,
	val authority: AutomationAuthority,
	val cooldownMs: Long,
	val retentionDays: Int,
) {
	fun normalized(): AutomationRuleDraft {
		val cleanName = name.trim()
		require(cleanName.isNotEmpty() && cleanName.length <= 160) { "Rule name must be between 1 and 160 characters" }
		require(cooldownMs in 0..2_592_000_000) { "Cooldown must be between 0 and 30 days" }
		require(retentionDays in 1..3_650) { "Retention must be between 1 and 3650 days" }
		require(trigger.value.wireKind() == trigger.kind.wireValue) { "Trigger kind does not match its value" }
		require(action.value.wireKind() == action.kind.wireValue) { "Action kind does not match its value" }
		val needsDevice = trigger.kind in PHONE_TRIGGER_KINDS || action.kind == AutomationActionKind.PHONE_COMMAND
		require(!needsDevice || scope == AutomationScope.DEVICE) { "Phone triggers and actions must be scoped to this device" }
		when (authority) {
			AutomationAuthority.OBSERVATION ->
				require(action.kind == AutomationActionKind.RECORD) { "Observation rules must record their event" }
			AutomationAuthority.RECOMMENDATION ->
				require(action.kind == AutomationActionKind.NOTIFY || action.kind == AutomationActionKind.ASK_CLARA) {
					"Recommendation rules must notify you or ask Clara"
				}
			else -> require(action.kind != AutomationActionKind.RECORD) { "Record actions require observation authority" }
		}
		if (authority == AutomationAuthority.EXECUTION && action.kind == AutomationActionKind.PHONE_COMMAND) {
			val commandKind = action.value.automationString("commandKind")
			require(commandKind in AUTO_EXECUTABLE_PHONE_COMMANDS) { "This phone action requires confirmation" }
		}
		return if (cleanName == name) this else copy(name = cleanName)
	}

	companion object {
		fun from(rule: AutomationRule): AutomationRuleDraft =
			AutomationRuleDraft(
				name = rule.name,
				enabled = rule.enabled,
				scope = rule.scope,
				trigger = rule.trigger,
				action = rule.action,
				authority = rule.authority,
				cooldownMs = rule.cooldownMs,
				retentionDays = rule.retentionDays,
			)
	}
}

/**
 * Durable Android facade for Core-owned automations. Reads come from the
 * encrypted mirror and mutations from the encrypted crash-safe outbox.
 */
class AutomationRepository(
	private val core: ClaraRepository,
	private val newId: () -> String = { UUID.randomUUID().toString() },
	private val now: () -> Long = System::currentTimeMillis,
) {
	private val localRevision = MutableStateFlow(0L)

	suspend fun snapshot(): AutomationSnapshot = buildSnapshot(core.rows(RULES_ENTITY), core.rows(RUNS_ENTITY), queued())

	fun observeSnapshot(): Flow<AutomationSnapshot> =
		combine(core.revision, localRevision) { _, _ -> snapshot() }.distinctUntilChanged()

	suspend fun create(
		draft: AutomationRuleDraft,
		draftUpdates: Map<String, String?> = emptyMap(),
	): Result<String> =
		runCatching {
			val normalized = draft.normalized()
			val id = newId().lowercase().also(::requireUuid)
			queue(OP_RULE_CREATE, normalized.payload(id = id), draftUpdates)
			id
		}

	suspend fun update(
		rule: AutomationRule,
		draft: AutomationRuleDraft,
		draftUpdates: Map<String, String?> = emptyMap(),
	): Result<Unit> =
		runCatching {
			requireEditable(rule.id)
			queue(OP_RULE_UPDATE, draft.normalized().payload(id = rule.id, expectedRevision = rule.revision), draftUpdates)
		}

	suspend fun setEnabled(
		rule: AutomationRule,
		enabled: Boolean,
	): Result<Unit> = update(rule, AutomationRuleDraft.from(rule).copy(enabled = enabled))

	suspend fun archive(
		rule: AutomationRule,
		draftUpdates: Map<String, String?> = emptyMap(),
	): Result<Unit> =
		runCatching {
			require(!rule.archived) { "Rule is already archived" }
			requireEditable(rule.id)
			queue(OP_RULE_ARCHIVE, revisionPayload(rule), draftUpdates)
		}

	suspend fun restore(
		rule: AutomationRule,
		draftUpdates: Map<String, String?> = emptyMap(),
	): Result<Unit> =
		runCatching {
			require(rule.archived) { "Rule is not archived" }
			requireEditable(rule.id)
			queue(OP_RULE_RESTORE, revisionPayload(rule), draftUpdates)
		}

	suspend fun approve(run: AutomationRun): Result<Unit> = decide(run, AutomationRunDecision.APPROVE)

	suspend fun deny(run: AutomationRun): Result<Unit> = decide(run, AutomationRunDecision.DENY)

	suspend fun cancel(run: AutomationRun): Result<Unit> = decide(run, AutomationRunDecision.CANCEL)

	suspend fun retry(change: AutomationChange): Result<Unit> =
		if (change.phase != AutomationChangePhase.FAILED) {
			Result.failure(IllegalStateException("Only failed changes can be retried"))
		} else {
			core.retryFailedChange(change.idemKey).onSuccess { localRevision.update { it + 1 } }
		}

	suspend fun discard(change: AutomationChange): Result<Unit> =
		if (change.phase != AutomationChangePhase.FAILED) {
			Result.failure(IllegalStateException("Only failed changes can be discarded"))
		} else {
			core.discardFailedChange(change.idemKey).onSuccess { localRevision.update { it + 1 } }
		}

	private suspend fun decide(
		run: AutomationRun,
		decision: AutomationRunDecision,
	): Result<Unit> =
		runCatching {
			require(queued().none { it.targetId() == run.id }) { "A decision for this run is already pending" }
			when (decision) {
				AutomationRunDecision.APPROVE,
				AutomationRunDecision.DENY,
				-> require(run.requiresDecision) { "This run no longer requires a decision" }
				AutomationRunDecision.CANCEL -> require(run.cancellable) { "This run can no longer be cancelled" }
			}
			queue(decision.operation, buildJsonObject { put("id", run.id) })
		}

	private suspend fun requireEditable(id: String) {
		require(queued().none { it.targetId() == id }) { "A change for this rule is already pending" }
	}

	private suspend fun queue(
		operation: String,
		payload: JsonObject,
		draftUpdates: Map<String, String?> = emptyMap(),
	) {
		if (draftUpdates.isEmpty()) {
			core.mutate(operation, payload).getOrThrow()
		} else {
			core.mutateWithDraftUpdates(operation, payload, draftUpdates).getOrThrow()
		}
		localRevision.update { it + 1 }
	}

	private suspend fun queued(): List<QueuedChange> = core.queuedChanges(AUTOMATION_OPERATIONS)

	private fun AutomationRuleDraft.payload(
		id: String,
		expectedRevision: Long? = null,
	): JsonObject =
		buildJsonObject {
			put("id", id)
			expectedRevision?.let { put("expected_revision", it) }
			put("name", name)
			put("scope", scope.wireValue)
			put("trigger", trigger.value)
			put("action", action.mutationValue())
			put("authority", authority.wireValue)
			put("enabled", enabled)
			put("cooldown_ms", cooldownMs)
			put("retention_days", retentionDays)
		}

	private fun revisionPayload(rule: AutomationRule): JsonObject =
		buildJsonObject {
			put("id", rule.id)
			put("expected_revision", rule.revision)
		}

	private fun buildSnapshot(
		ruleRows: List<JsonObject>,
		runRows: List<JsonObject>,
		queued: List<QueuedChange>,
	): AutomationSnapshot {
		val rules = parseAutomationRules(ruleRows).associateByTo(linkedMapOf(), AutomationRule::id)
		val runs = parseAutomationRuns(runRows).associateByTo(linkedMapOf(), AutomationRun::id)
		val ruleChanges = linkedMapOf<String, MutableList<AutomationChange>>()
		val runChanges = linkedMapOf<String, MutableList<AutomationChange>>()
		val unattached = mutableListOf<AutomationChange>()
		for (row in queued) {
			val targetId = row.targetId()
			if (targetId == null) {
				unattached += row.toAutomationChange("outbox:${row.idemKey}")
				continue
			}
			val change = row.toAutomationChange(targetId)
			when (row.operation) {
				OP_RULE_CREATE -> {
					ruleChanges.getOrPut(targetId, ::mutableListOf) += change
					val optimistic = optimisticRule(row.payload, null) ?: continue
					rules.putIfAbsent(targetId, optimistic)
				}
				OP_RULE_UPDATE -> if (row.status == QueuedChangeStatus.PENDING) {
					ruleChanges.getOrPut(targetId, ::mutableListOf) += change
					optimisticRule(row.payload, rules[targetId])?.let { rules[targetId] = it }
				} else ruleChanges.getOrPut(targetId, ::mutableListOf) += change
				OP_RULE_ARCHIVE -> if (row.status == QueuedChangeStatus.PENDING) {
					ruleChanges.getOrPut(targetId, ::mutableListOf) += change
					rules[targetId]?.let { rules[targetId] = it.copy(archivedAt = now(), updatedAt = now()) }
				} else ruleChanges.getOrPut(targetId, ::mutableListOf) += change
				OP_RULE_RESTORE -> if (row.status == QueuedChangeStatus.PENDING) {
					ruleChanges.getOrPut(targetId, ::mutableListOf) += change
					rules[targetId]?.let { rules[targetId] = it.copy(archivedAt = null, updatedAt = now()) }
				} else ruleChanges.getOrPut(targetId, ::mutableListOf) += change
				else -> runChanges.getOrPut(targetId, ::mutableListOf) += change
			}
		}
		val ruleStates =
			rules.values
				.map { AutomationRuleState(it, ruleChanges.remove(it.id).orEmpty()) }
				.sortedWith(compareBy<AutomationRuleState> { it.rule.archived }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.rule.name })
		val runStates =
			runs.values
				.map { run ->
					val changes = runChanges.remove(run.id).orEmpty()
					val decision = changes.lastOrNull()?.operation?.let(::decisionForOperation)
					AutomationRunState(run, decision, changes)
				}
				.sortedByDescending { it.run.createdAt }
		for (remaining in ruleChanges.values) unattached += remaining
		for (remaining in runChanges.values) unattached += remaining
		return AutomationSnapshot(ruleStates, runStates, unattached)
	}

	private fun optimisticRule(
		payload: JsonObject,
		current: AutomationRule?,
	): AutomationRule? =
		runCatching {
			val draft = payload.toDraft(current).normalized()
			val timestamp = now()
			AutomationRule(
				id = payload.requiredString("id"),
				name = draft.name,
				enabled = draft.enabled,
				scope = draft.scope,
				trigger = draft.trigger,
				action = draft.action,
				authority = draft.authority,
				cooldownMs = draft.cooldownMs,
				retentionDays = draft.retentionDays,
				createdBy = current?.createdBy ?: "this phone (pending)",
				createdAt = current?.createdAt ?: timestamp,
				updatedAt = timestamp,
				revision = current?.revision ?: 1,
				archivedAt = current?.archivedAt,
				lastFiredAt = current?.lastFiredAt,
				localExecution = current?.localExecution,
			)
		}.getOrNull()

	private fun JsonObject.toDraft(current: AutomationRule?): AutomationRuleDraft {
		val base = current?.let(AutomationRuleDraft::from)
		val triggerValue = this["trigger"] as? JsonObject ?: base?.trigger?.value ?: error("Trigger is missing")
		val actionValue = this["action"] as? JsonObject ?: base?.action?.mutationValue() ?: error("Action is missing")
		return AutomationRuleDraft(
			name = automationString("name") ?: base?.name ?: error("Name is missing"),
			enabled = this["enabled"]?.jsonPrimitive?.booleanOrNull ?: base?.enabled ?: error("Enabled is missing"),
			scope =
				automationString("scope")?.let { raw -> AutomationScope.entries.firstOrNull { it.wireValue == raw } }
					?: base?.scope
					?: error("Scope is missing"),
			trigger = AutomationTrigger(triggerKind(triggerValue), triggerValue),
			action = mutationAction(actionValue),
			authority =
				automationString("authority")?.let { raw -> AutomationAuthority.entries.firstOrNull { it.wireValue == raw } }
					?: base?.authority
					?: error("Authority is missing"),
			cooldownMs = this["cooldown_ms"]?.jsonPrimitive?.longOrNull ?: base?.cooldownMs ?: 0,
			retentionDays = this["retention_days"]?.jsonPrimitive?.intOrNull ?: base?.retentionDays ?: 90,
		)
	}

	private fun mutationAction(value: JsonObject): AutomationAction {
		val kind = value.wireKind().let { raw -> AutomationActionKind.entries.firstOrNull { it.wireValue == raw } }
			?: error("Action kind is invalid")
		if (kind != AutomationActionKind.PHONE_COMMAND) return AutomationAction(kind, value)
		val request = value["request"] as? JsonObject ?: error("Phone command request is invalid")
		val commandKind = request.automationString("kind") ?: error("Phone command kind is invalid")
		return AutomationAction(
			kind,
			JsonObject(
				mapOf(
					"kind" to JsonPrimitive(kind.wireValue),
					"commandKind" to JsonPrimitive(commandKind),
					"payload" to JsonObject(request.filterKeys { it != "kind" }),
				),
			),
		)
	}

	private fun triggerKind(value: JsonObject): AutomationTriggerKind =
		value.wireKind().let { raw -> AutomationTriggerKind.entries.firstOrNull { it.wireValue == raw } }
			?: error("Trigger kind is invalid")

	private fun QueuedChange.targetId(): String? = payload.automationString("id")

	private fun QueuedChange.toAutomationChange(targetId: String): AutomationChange =
		AutomationChange(
			idemKey = idemKey,
			operation = operation,
			targetId = targetId,
			phase =
				when {
					status == QueuedChangeStatus.FAILED -> AutomationChangePhase.FAILED
					attempts > 0 -> AutomationChangePhase.RETRYING
					else -> AutomationChangePhase.QUEUED
				},
			attempts = attempts,
			error = error,
		)

	private fun decisionForOperation(operation: String): AutomationRunDecision? =
		AutomationRunDecision.entries.firstOrNull { it.operation == operation }

	private fun requireUuid(value: String) {
		require(UUID_PATTERN.matches(value)) { "Automation identifier is invalid" }
	}

	private fun JsonObject.requiredString(key: String): String = automationString(key) ?: error("$key is invalid")

	companion object {
		const val RULES_ENTITY = "automationRules"
		const val RUNS_ENTITY = "automationRuns"
		const val OP_RULE_CREATE = "automation.rule.create"
		const val OP_RULE_UPDATE = "automation.rule.update"
		const val OP_RULE_ARCHIVE = "automation.rule.archive"
		const val OP_RULE_RESTORE = "automation.rule.restore"
		const val OP_LOCAL_CLAIM = "automation.local.claim"
		const val OP_LOCAL_RELEASE = "automation.local.release"
		const val OP_LOCAL_RUN = "automation.local.run"

		val AUTOMATION_OPERATIONS =
			setOf(
				OP_RULE_CREATE,
				OP_RULE_UPDATE,
				OP_RULE_ARCHIVE,
				OP_RULE_RESTORE,
				AutomationRunDecision.APPROVE.operation,
				AutomationRunDecision.DENY.operation,
				AutomationRunDecision.CANCEL.operation,
			)

	}
}
