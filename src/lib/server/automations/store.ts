import { join } from "node:path"
import { currentUserId, userDataDir, sanitizeUserId } from "../core/users"
import { automationFiles, type AutomationFiles } from "./files"
import type { JsonObject } from "$lib/server/events/store"
export const AUTOMATION_AUTHORITIES = [
	"observation",
	"recommendation",
	"preparation",
	"confirmation",
	"execution",
] as const
export type AutomationAuthority = (typeof AUTOMATION_AUTHORITIES)[number]
export type AutomationTriggerKind = "time" | "calendar" | "todo" | "clara"
export type AutomationActionKind = "record" | "notify" | "todo_create" | "ask_clara"
export type AutomationRunStatus =
	| "observed"
	| "recommended"
	| "prepared"
	| "pending_confirmation"
	| "pending_execution"
	| "executed"
	| "denied"
	| "skipped"
	| "failed"
	| "cancelled"
export interface AutomationDateParts extends JsonObject {
	year: number
	month: number
	day: number
	hour?: number
	minute?: number
	second?: number
	millisecond?: number
	timeZone?: string
}
export type AutomationTriggerInput =
	| {
			kind: "time"
			at: AutomationDateParts
			recurrence?: JsonObject | null
	  }
	| {
			kind: "calendar"
			event: "created" | "updated" | "deleted" | "starting"
			minutesBefore?: number
			query?: string
	  }
	| {
			kind: "todo"
			event: "created" | "updated" | "completed" | "reopened" | "due"
			minutesBefore?: number
			todoId?: number
			tags?: string[]
	  }
	| {
			kind: "clara"
			eventTypes: string[]
	  }
export type AutomationActionInput =
	| {
			kind: "record"
	  }
	| {
			kind: "notify"
			title: string
			body: string
	  }
	| {
			kind: "todo_create"
			title: string
			description?: string
			tags?: string[]
	  }
	| {
			kind: "ask_clara"
			prompt: string
	  }
export interface AutomationRuleInput {
	id?: string
	name: string
	enabled?: boolean
	trigger: AutomationTriggerInput
	action: AutomationActionInput
	authority: AutomationAuthority
	cooldownMs?: number
	retentionDays?: number
	createdBy?: string
}
export interface AutomationRulePatch {
	name?: string
	enabled?: boolean
	trigger?: AutomationTriggerInput
	action?: AutomationActionInput
	authority?: AutomationAuthority
	cooldownMs?: number
	retentionDays?: number
}
export interface AutomationRule {
	id: string
	name: string
	enabled: boolean
	trigger: Record<string, unknown>
	action: Record<string, unknown>
	authority: AutomationAuthority
	cooldownMs: number
	retentionDays: number
	createdBy: string
	createdAt: number
	updatedAt: number
	revision: number
	archivedAt: number | null
	lastFiredAt: number | null
}
export interface AutomationRun {
	id: string
	ruleId: string
	ruleName: string
	ruleRevision: number
	triggerEventId: string
	triggerKind: AutomationTriggerKind
	triggerPayload: Record<string, unknown>
	action: Record<string, unknown>
	authority: AutomationAuthority
	status: AutomationRunStatus
	createdAt: number
	completedAt: number | null
	result: Record<string, unknown> | null
	error: string | null
}
export interface AutomationStore {
	userId: string
	files: AutomationFiles
	atomic<T>(fn: () => T): T
	putRun(run: AutomationRun): void
	putRule(rule: AutomationRule): void
	findRunForEvent(ruleId: string, eventId: string): AutomationRun | null
	createRule(input: AutomationRuleInput, now?: number): Promise<AutomationRule>
	updateRule(id: string, patch: AutomationRulePatch, expectedRevision: number, now?: number): Promise<AutomationRule>
	archiveRule(id: string, expectedRevision: number, now?: number): AutomationRule
	restoreRule(id: string, expectedRevision: number, now?: number): AutomationRule
	getRule(id: string): AutomationRule | null
	listRules(options?: { archived?: boolean | "all" }): AutomationRule[]
	beginRun(
		ruleId: string,
		triggerEventId: string,
		triggerPayload: Record<string, unknown>,
		now?: number,
	): {
		run: AutomationRun
		duplicate: boolean
	} | null
	completeRun(
		runId: string,
		status: Exclude<AutomationRunStatus, "observed" | "prepared" | "pending_confirmation" | "pending_execution">,
		result?: Record<string, unknown> | null,
		error?: string | null,
		now?: number,
	): AutomationRun
	annotateRun(runId: string, result: Record<string, unknown>): AutomationRun
	approveRun(runId: string, approvedBy: string, now?: number): AutomationRun
	getRun(id: string): AutomationRun | null
	listRuns(ruleId: string, limit?: number, afterId?: string): AutomationRun[]
	listOpenRuns(options?: { limit?: number }): AutomationRun[]
	pruneRuns(now?: number): number
}
export function createAutomationStore(
	root = join(userDataDir(currentUserId()), "automations"),
	userId = currentUserId(),
): AutomationStore {
	const files = automationFiles(root)
	const mutate = <T>(op: string, args: Record<string, unknown>) => files.atomic(() => files.query<T>(op, args))
	return {
		files,
		userId,
		atomic: (fn) => files.atomic(fn),
		putRule: (rule) => mutate("rulePut", { rule }),
		putRun: (run) => mutate("runPut", { run }),
		findRunForEvent: (ruleId, eventId) => files.query("findRun", { ruleId, eventId }),
		async createRule(input, now = Date.now()) {
			const normalized = await files.queryAsync("normalizeRule", { input, now })
			return mutate("ruleCreate", { input, normalized, now })
		},
		async updateRule(id, patch, expectedRevision, now = Date.now()) {
			const current = files.query<AutomationRule | null>("ruleGet", { id })
			if (!current) throw new Error("automation_not_found")
			const normalized = await files.queryAsync("normalizeRule", { input: patch, current, now })
			return mutate("ruleUpdate", { id, patch, normalized, expectedRevision, now })
		},
		archiveRule: (id, expectedRevision, now = Date.now()) => mutate("ruleArchive", { id, expectedRevision, now }),
		restoreRule: (id, expectedRevision, now = Date.now()) => mutate("ruleRestore", { id, expectedRevision, now }),
		getRule: (id) => files.query("ruleGet", { id }),
		listRules: (options = {}) => files.query("ruleList", options),
		beginRun: (ruleId, eventId, payload, now = Date.now()) => mutate("runBegin", { ruleId, eventId, payload, now }),
		completeRun: (id, status, result = null, error = null, now = Date.now()) =>
			mutate("runComplete", { id, status, result, error, now }),
		annotateRun: (id, result) => mutate("runAnnotate", { id, result }),
		approveRun: (id, actor, now = Date.now()) => mutate("runApprove", { id, actor, now }),
		getRun: (id) => files.query("runGet", { id }),
		listRuns: (ruleId, limit = 100, afterId) => files.query("runList", { ruleId, limit, afterId }),
		listOpenRuns: (options = {}) => files.query("runOpen", options),
		pruneRuns: (now = Date.now()) => mutate("runPrune", { now }),
	}
}
let testStore: AutomationStore | null = null
const userStores = new Map<string, AutomationStore>()
export function getAutomationStore(userId = currentUserId()): AutomationStore {
	if (testStore?.userId === sanitizeUserId(userId)) return testStore
	const id = sanitizeUserId(userId)
	let store = userStores.get(id)
	if (!store) {
		const directory = userDataDir(id)
		store = createAutomationStore(join(directory, "automations"), id)
		userStores.set(id, store)
	}
	return store
}
export function __setAutomationStoreForTests(store: AutomationStore | null) {
	testStore = store
}
