import { canonicalJsonLoose } from "@clara/pipe"
import { createHash } from "node:crypto"
import { datePartsToEpochMs, previousRecurrenceOccurrence } from "$lib/server/events/store"
import { automationRuleMatches, type AutomationEvent } from "./evaluator"
import {
	automationLocalGrantedRule,
	automationLocalGrantForReport,
	ensureAutomationLocalExecutionSchema,
} from "./local-grants"
import type { AutomationRun, AutomationRunStatus, AutomationStore, AutomationTriggerKind } from "./store"

export {
	activeAutomationLocalGrant,
	automationLocalRuleDigest,
	claimAutomationLocalExecution,
	ensureAutomationLocalExecutionSchema,
	isAutomationLocallyExecutable,
	releaseAutomationLocalExecution,
	revokeAutomationLocalGrantsForDevice,
} from "./local-grants"
export type { AutomationLocalGrant } from "./local-grants"

export interface AutomationLocalRunResult {
	run: AutomationRun
	duplicate: boolean
}

type Json = Record<string, unknown>

const TERMINAL_LOCAL_STATUSES = new Set<AutomationRunStatus>(["executed", "failed", "skipped"])
const PHONE_TRIGGER_KINDS = new Set<AutomationTriggerKind>([
	"notification",
	"location",
	"activity",
	"charging",
	"connectivity",
	"health",
])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_DEVICE_KEY = 1_024
const MAX_EVENT_ID = 200
const MAX_ERROR = 1_000
const MAX_JSON_BYTES = 256 * 1_024
const STORED_EVENT_KEY = "__claraAutomationEvent"

export function recordAutomationLocalRun(
	payload: Json,
	devicePubkey: string,
	store: AutomationStore,
	reportedAt = Date.now(),
): AutomationLocalRunResult {
	assertExactKeys(
		payload,
		new Set([
			"grant_id",
			"run_id",
			"rule_id",
			"rule_revision",
			"trigger_event_id",
			"trigger_kind",
			"occurred_at",
			"trigger_payload",
			"started_at",
			"completed_at",
			"status",
			"result",
			"error",
		]),
	)
	const device = boundedText(devicePubkey, MAX_DEVICE_KEY, "device_identity_required")
	const grantId = uuid(payload.grant_id, "automation_local_grant_id_invalid")
	const runId = uuid(payload.run_id, "automation_run_id_invalid")
	const ruleId = boundedText(payload.rule_id, 100, "automation_id_invalid")
	const ruleRevision = safeInteger(payload.rule_revision, 1, Number.MAX_SAFE_INTEGER, "automation_revision_invalid")
	const triggerKind = boundedText(
		payload.trigger_kind,
		30,
		"automation_trigger_kind_invalid",
	) as AutomationTriggerKind
	const occurredAt = safeTime(payload.occurred_at)
	const startedAt = safeTime(payload.started_at)
	const completedAt = safeTime(payload.completed_at)
	const now = safeTime(reportedAt)
	if (startedAt < occurredAt || completedAt < startedAt) throw new Error("automation_local_run_time_invalid")
	const status = boundedText(payload.status, 30, "automation_run_status_invalid") as AutomationRunStatus
	if (!TERMINAL_LOCAL_STATUSES.has(status)) throw new Error("automation_run_status_invalid")
	const triggerPayload = boundedObject(payload.trigger_payload, "automation_event_payload_invalid")
	const sourceEventId = boundedText(payload.trigger_event_id, MAX_EVENT_ID, "automation_event_id_invalid")
	const triggerEventId = normalizedLocalEventId(
		triggerKind,
		sourceEventId,
		device,
		ruleId,
		occurredAt,
		triggerPayload,
	)
	const result = payload.result === undefined ? null : boundedObject(payload.result, "automation_run_result_invalid")
	const error =
		payload.error === undefined ? null : boundedText(payload.error, MAX_ERROR, "automation_run_error_invalid")
	if (status === "executed" && error !== null) throw new Error("automation_run_error_invalid")
	if (status === "failed" && error === null) throw new Error("automation_run_error_invalid")

	ensureAutomationLocalExecutionSchema(store.db)
	return store.db.transaction(() => {
		const grant = automationLocalGrantForReport(store.db, grantId, device)
		if (grant?.rule_id !== ruleId || grant.rule_revision !== ruleRevision) {
			throw new Error("automation_local_grant_invalid")
		}
		if (grant.revoked_at !== null && completedAt > grant.revoked_at)
			throw new Error("automation_local_grant_revoked")
		const grantedRule = automationLocalGrantedRule(grant)
		if (grantedRule.trigger.kind !== triggerKind) throw new Error("automation_trigger_kind_invalid")
		const event: AutomationEvent = {
			id: triggerEventId,
			kind: triggerKind,
			occurredAt,
			payload: triggerPayload,
			devicePubkey: device,
			...(triggerKind === "time" || triggerKind === "todo" || triggerKind === "calendar"
				? { targetRuleId: ruleId }
				: {}),
		}
		if (!localScheduleMatches(grantedRule, event)) throw new Error("automation_local_trigger_mismatch")
		if (!automationRuleMatches(grantedRule, event)) throw new Error("automation_local_trigger_mismatch")

		const existing = store.getRun(runId)
		if (existing) {
			if (
				existing.ruleId === ruleId &&
				existing.ruleRevision === ruleRevision &&
				existing.triggerEventId === triggerEventId &&
				(existing.result?.localExecution as Json | undefined)?.grantId === grantId
			) {
				return { run: existing, duplicate: true }
			}
			throw new Error("automation_run_id_conflict")
		}
		const byEvent = store.db
			.prepare(`SELECT id FROM automation_runs WHERE rule_id = ? AND trigger_event_id = ?`)
			.get(ruleId, triggerEventId) as { id: string } | undefined
		if (byEvent) return { run: store.getRun(byEvent.id)!, duplicate: true }

		const storedPayload = {
			...triggerPayload,
			[STORED_EVENT_KEY]: {
				occurredAt,
				devicePubkey: device,
				targetRuleId: event.targetRuleId ?? null,
				lineageRuleIds: [ruleId],
				observation: null,
			},
		}
		const localExecution = {
			grantId,
			devicePubkey: device,
			ruleDigest: grant.rule_digest,
			issuedAt: grant.issued_at,
			startedAt,
			completedAt,
			reportedAt: now,
		}
		const completedResult = { ...(result ?? {}), localExecution }
		store.db
			.prepare(
				`INSERT INTO automation_runs
				 (id, rule_id, rule_name, rule_revision, device_pubkey, trigger_event_id, trigger_kind,
				  trigger_payload_json, action_json, authority, status, created_at, completed_at, result_json, error)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'execution', ?, ?, ?, ?, ?)`,
			)
			.run(
				runId,
				ruleId,
				grant.rule_name,
				grant.rule_revision,
				device,
				triggerEventId,
				triggerKind,
				canonicalJsonLoose(storedPayload),
				grant.action_json,
				status,
				startedAt,
				completedAt,
				canonicalJsonLoose(completedResult),
				error,
			)
		const current = store.getRule(ruleId)
		if (current?.revision === grant.rule_revision) {
			store.db.prepare(`UPDATE automation_rules SET last_fired_at = ? WHERE id = ?`).run(occurredAt, ruleId)
		}
		return { run: store.getRun(runId)!, duplicate: false }
	})()
}

function localScheduleMatches(rule: ReturnType<typeof automationLocalGrantedRule>, event: AutomationEvent): boolean {
	if (PHONE_TRIGGER_KINDS.has(event.kind)) return true
	if (event.payload.scheduledFor !== event.occurredAt) return false
	if (event.kind === "todo") {
		return (
			Number.isSafeInteger(event.payload.dueFor) &&
			Number.isSafeInteger(event.payload.minutesBefore) &&
			(event.payload.dueFor as number) - (event.payload.minutesBefore as number) * 60_000 === event.occurredAt
		)
	}
	if (event.kind === "calendar") {
		return (
			Number.isSafeInteger(event.payload.startsAt) &&
			Number.isSafeInteger(event.payload.minutesBefore) &&
			(event.payload.startsAt as number) - (event.payload.minutesBefore as number) * 60_000 === event.occurredAt
		)
	}
	if (event.kind !== "time") return false
	try {
		const at = boundedObject(rule.trigger.at, "automation_local_trigger_mismatch")
		const recurrence = rule.trigger.recurrence
		const occurrence = recurrence
			? previousRecurrenceOccurrence(
					at,
					boundedObject(recurrence, "automation_local_trigger_mismatch"),
					event.occurredAt,
					true,
				)
			: { epochMs: datePartsToEpochMs(at, "automation local time"), at }
		return (
			occurrence?.epochMs === event.occurredAt &&
			canonicalJsonLoose(event.payload.at) === canonicalJsonLoose(occurrence.at)
		)
	} catch {
		return false
	}
}

function normalizedLocalEventId(
	kind: AutomationTriggerKind,
	sourceEventId: string,
	devicePubkey: string,
	ruleId: string,
	occurredAt: number,
	payload: Json,
): string {
	if (PHONE_TRIGGER_KINDS.has(kind)) {
		const normalized = uuid(sourceEventId, "automation_event_id_invalid")
		const deviceNamespace = createHash("sha256").update(devicePubkey).digest("hex")
		return `phone:${deviceNamespace}:${normalized}`
	}
	let expected: string
	if (kind === "time") {
		if (payload.scheduledFor !== occurredAt) throw new Error("automation_local_trigger_mismatch")
		expected = `time:${ruleId}:${occurredAt}`
	} else if (kind === "todo") {
		const todoId = safeInteger(payload.todoId, 1, Number.MAX_SAFE_INTEGER, "automation_local_trigger_mismatch")
		const dueFor = safeTime(payload.dueFor)
		const minutesBefore = safeInteger(payload.minutesBefore, 0, 525_600, "automation_local_trigger_mismatch")
		expected = `todo-due:${ruleId}:${todoId}:${dueFor}:${minutesBefore}`
	} else if (kind === "calendar") {
		const eventId = safeInteger(payload.eventId, 1, Number.MAX_SAFE_INTEGER, "automation_local_trigger_mismatch")
		const startsAt = safeTime(payload.startsAt)
		const minutesBefore = safeInteger(payload.minutesBefore, 0, 525_600, "automation_local_trigger_mismatch")
		expected = `calendar-start:${ruleId}:${eventId}:${startsAt}:${minutesBefore}`
	} else {
		throw new Error("automation_local_trigger_mismatch")
	}
	if (sourceEventId !== expected) throw new Error("automation_event_id_invalid")
	return expected
}

function boundedObject(value: unknown, error: string): Json {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error)
	const normalized = structuredClone(value as Json)
	if (Buffer.byteLength(canonicalJsonLoose(normalized), "utf8") > MAX_JSON_BYTES) throw new Error(error)
	return normalized
}

function boundedText(value: unknown, max: number, error: string): string {
	if (typeof value !== "string") throw new Error(error)
	const normalized = value.trim()
	if (!normalized || normalized.length > max || [...normalized].some(invalidControl)) throw new Error(error)
	return normalized
}

function invalidControl(value: string): boolean {
	const code = value.codePointAt(0)!
	return code < 0x20 || code === 0x7f
}

function safeInteger(value: unknown, min: number, max: number, error: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(error)
	return value as number
}

function safeTime(value: unknown): number {
	return safeInteger(value, 0, Number.MAX_SAFE_INTEGER, "automation_local_run_time_invalid")
}

function uuid(value: unknown, error: string): string {
	const id = boundedText(value, 100, error).toLowerCase()
	if (!UUID.test(id)) throw new Error(error)
	return id
}

function assertExactKeys(value: Json, allowed: Set<string>): void {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("automation_local_payload_invalid")
	if (Object.keys(value).some((key) => !allowed.has(key))) throw new Error("automation_local_payload_field_invalid")
}
