import { createHash } from "node:crypto"
import {
	approveAndExecuteAutomationRun,
	resumeAcceptedAutomationRun,
	cancelAutomationRun,
	denyAutomationRun,
	type AutomationActionDependencies,
} from "./evaluator"
import { requestAutomationScheduleRefresh } from "./reschedule-signal"
import {
	type AutomationActionInput,
	type AutomationAuthority,
	type AutomationRule,
	type AutomationRuleInput,
	type AutomationRulePatch,
	type AutomationRun,
	type AutomationStore,
	type AutomationTriggerInput,
} from "./store"

type Json = Record<string, unknown>
type AutomationScope = "global" | "device"

const CREATE_FIELDS = new Set([
	"id",
	"name",
	"scope",
	"trigger",
	"action",
	"authority",
	"enabled",
	"cooldown_ms",
	"retention_days",
])
const UPDATE_FIELDS = new Set([
	"id",
	"expected_revision",
	"name",
	"scope",
	"trigger",
	"action",
	"authority",
	"enabled",
	"cooldown_ms",
	"retention_days",
])
const REVISION_FIELDS = new Set(["id", "expected_revision"])
const RUN_FIELDS = new Set(["id"])

export function androidAutomationActor(userId: string, devicePubkey: string): string {
	const fingerprint = createHash("sha256").update(devicePubkey).digest("hex").slice(0, 16)
	return `user:${userId}:android:${fingerprint}`
}

export function createPipeAutomationRule(
	payload: Json,
	devicePubkey: string,
	actor: string,
	store: AutomationStore,
): Json {
	rejectUnknown(payload, CREATE_FIELDS)
	const scope = requiredScope(payload.scope)
	const input: AutomationRuleInput = {
		name: requiredString(payload.name, "automation_name_invalid"),
		trigger: requiredObject(payload.trigger, "automation_trigger_invalid") as unknown as AutomationTriggerInput,
		action: requiredObject(payload.action, "automation_action_invalid") as unknown as AutomationActionInput,
		authority: requiredString(payload.authority, "automation_authority_invalid") as AutomationAuthority,
		devicePubkey: scope === "device" ? devicePubkey : null,
		createdBy: actor,
	}
	if (payload.id !== undefined) input.id = requiredString(payload.id, "automation_id_invalid")
	if (payload.enabled !== undefined) input.enabled = requiredBoolean(payload.enabled, "automation_enabled_invalid")
	if (payload.cooldown_ms !== undefined)
		input.cooldownMs = requiredInteger(payload.cooldown_ms, 0, 2_592_000_000, "automation_cooldown_invalid")
	if (payload.retention_days !== undefined)
		input.retentionDays = requiredInteger(payload.retention_days, 1, 3_650, "automation_retention_invalid")

	const rule = store.createRule(input)
	requestAutomationScheduleRefresh()
	return pipeRule(rule)
}

export function updatePipeAutomationRule(payload: Json, devicePubkey: string, store: AutomationStore): Json {
	rejectUnknown(payload, UPDATE_FIELDS)
	const id = requiredString(payload.id, "automation_id_invalid")
	const current = accessibleRule(id, devicePubkey, store)
	const patch: AutomationRulePatch = {}
	if (payload.name !== undefined) patch.name = requiredString(payload.name, "automation_name_invalid")
	if (payload.scope !== undefined)
		patch.devicePubkey = requiredScope(payload.scope) === "device" ? devicePubkey : null
	if (payload.trigger !== undefined)
		patch.trigger = requiredObject(
			payload.trigger,
			"automation_trigger_invalid",
		) as unknown as AutomationTriggerInput
	if (payload.action !== undefined)
		patch.action = requiredObject(payload.action, "automation_action_invalid") as unknown as AutomationActionInput
	if (payload.authority !== undefined)
		patch.authority = requiredString(payload.authority, "automation_authority_invalid") as AutomationAuthority
	if (payload.enabled !== undefined) patch.enabled = requiredBoolean(payload.enabled, "automation_enabled_invalid")
	if (payload.cooldown_ms !== undefined)
		patch.cooldownMs = requiredInteger(payload.cooldown_ms, 0, 2_592_000_000, "automation_cooldown_invalid")
	if (payload.retention_days !== undefined)
		patch.retentionDays = requiredInteger(payload.retention_days, 1, 3_650, "automation_retention_invalid")
	if (Object.keys(patch).length === 0) throw new Error("automation_patch_empty")

	const rule = store.updateRule(
		current.id,
		patch,
		requiredInteger(payload.expected_revision, 1, Number.MAX_SAFE_INTEGER, "automation_revision_invalid"),
	)
	requestAutomationScheduleRefresh()
	return pipeRule(rule)
}

export function archivePipeAutomationRule(
	payload: Json,
	devicePubkey: string,
	store: AutomationStore,
	restore: boolean,
): Json {
	rejectUnknown(payload, REVISION_FIELDS)
	const current = accessibleRule(requiredString(payload.id, "automation_id_invalid"), devicePubkey, store)
	const expectedRevision = requiredInteger(
		payload.expected_revision,
		1,
		Number.MAX_SAFE_INTEGER,
		"automation_revision_invalid",
	)
	const rule = restore
		? store.restoreRule(current.id, expectedRevision)
		: store.archiveRule(current.id, expectedRevision)
	requestAutomationScheduleRefresh()
	return pipeRule(rule)
}

export async function decidePipeAutomationRun(
	payload: Json,
	devicePubkey: string,
	actor: string,
	store: AutomationStore,
	decision: "approve" | "deny" | "cancel",
	dependencies: Partial<AutomationActionDependencies> = {},
	replayAccepted = false,
): Promise<Json> {
	rejectUnknown(payload, RUN_FIELDS)
	const run = accessibleRun(requiredString(payload.id, "automation_run_id_invalid"), devicePubkey, store)
	const deps = { ...dependencies, store }
	if (
		replayAccepted &&
		run.completedAt !== null &&
		((decision === "deny" && run.status === "denied" && (run.result?.denial as { by?: unknown })?.by === actor) ||
			(decision === "cancel" &&
				run.status === "cancelled" &&
				(run.result?.cancellation as { by?: unknown })?.by === actor))
	)
		return pipeRun(run)
	const decided =
		decision === "approve"
			? await (replayAccepted
					? resumeAcceptedAutomationRun(run.id, actor, deps)
					: approveAndExecuteAutomationRun(run.id, actor, deps))
			: decision === "deny"
				? denyAutomationRun(run.id, actor, deps)
				: cancelAutomationRun(run.id, actor, deps)
	return pipeRun(decided)
}

function accessibleRule(id: string, devicePubkey: string, store: AutomationStore): AutomationRule {
	const rule = store.getRule(id)
	if (!rule || (rule.devicePubkey !== null && rule.devicePubkey !== devicePubkey)) {
		throw new Error("automation_not_found")
	}
	return rule
}

function accessibleRun(id: string, devicePubkey: string, store: AutomationStore): AutomationRun {
	const run = store.getRun(id)
	if (!run || (run.devicePubkey !== null && run.devicePubkey !== devicePubkey)) {
		throw new Error("automation_run_not_found")
	}
	return run
}

function pipeRule(rule: AutomationRule): Json {
	return {
		id: rule.id,
		name: rule.name,
		enabled: rule.enabled,
		scope: rule.devicePubkey === null ? "global" : "device",
		trigger: rule.trigger,
		action: rule.action,
		authority: rule.authority,
		cooldown_ms: rule.cooldownMs,
		retention_days: rule.retentionDays,
		created_by: rule.createdBy,
		created_at: rule.createdAt,
		updated_at: rule.updatedAt,
		revision: rule.revision,
		archived_at: rule.archivedAt,
		last_fired_at: rule.lastFiredAt,
	}
}

function pipeRun(run: AutomationRun): Json {
	return {
		id: run.id,
		rule_id: run.ruleId,
		rule_name: run.ruleName,
		rule_revision: run.ruleRevision,
		scope: run.devicePubkey === null ? "global" : "device",
		trigger_event_id: run.triggerEventId,
		trigger_kind: run.triggerKind,
		trigger_payload: run.triggerPayload,
		action: run.action,
		authority: run.authority,
		status: run.status,
		created_at: run.createdAt,
		completed_at: run.completedAt,
		result: run.result,
		error: run.error,
	}
}

function requiredScope(value: unknown): AutomationScope {
	if (value !== "global" && value !== "device") throw new Error("automation_scope_invalid")
	return value
}

function requiredString(value: unknown, error: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(error)
	return value
}

function requiredObject(value: unknown, error: string): Json {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error)
	return value as Json
}

function requiredBoolean(value: unknown, error: string): boolean {
	if (typeof value !== "boolean") throw new Error(error)
	return value
}

function requiredInteger(value: unknown, min: number, max: number, error: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(error)
	return value as number
}

function rejectUnknown(payload: Json, allowed: ReadonlySet<string>): void {
	if (Object.keys(payload).some((key) => !allowed.has(key))) throw new Error("automation_payload_field_invalid")
}
