import { randomUUID } from "node:crypto"
import { AutonomyScheduler, type ScheduledScope } from "./scheduler"
import { autonomySchedules } from "./schedule"
import { cycleCompletedAt } from "./cycle-work"
import { isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import { loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, loadProfileRecords, runWithUserContext } from "../core/users"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { expandSettings } from "../core/workspace"
import {
	errorMessage,
	formatLocalDateTime,
	formatLocalDateTimeWithWeekday,
	normalizeAutonomySettings,
	type AutonomyKind,
} from "@clara/shared"
import { llmString } from "../llm/strings"
import { createMemoryStore } from "../memory/factory"
import { formatEventContext } from "../events/context"
import type { MemoryRecord } from "../memory/store"
import type { EventHandle } from "../events/store"
import { emitActivity } from "../observability/activity"
import type { Settings } from "$lib/types/settings"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { loadRecentNotifications } from "../notifications/system-channel"
import { ensureHeartbeatFile } from "./heartbeat"
import { ensureAutonomySession } from "./sessions"
import { appendChatMessage, loadChatMessages } from "../chat/sessions"
import { startPersistentChatRun } from "../chat/runner"

export interface AutonomyTickResult {
	ran: boolean
	response: string | null
}

export interface AutonomyTickOptions {
	kind?: AutonomyKind
	eventHandle?: EventHandle
	now?: number
	userId?: string
	settings?: Settings
	isAgentBusy?: () => boolean
	runTurn?: (input: AutonomyTurnInput) => Promise<string>
	sessionsHandle?: FileChatStore
	signal?: AbortSignal
}

let autonomyStarted = false
let scheduledController = new AbortController()
const scheduler = new AutonomyScheduler({
	store: autonomySchedules,
	scopes: async () => {
		const settings = expandSettings(await loadSettings())
		const autonomy = normalizeAutonomySettings(settings.autonomy)
		const scopes: ScheduledScope[] = []
		if (autonomy.generic.enabled)
			scopes.push({
				kind: "generic",
				userId: GLOBAL_PLAYBOOK_USER_ID,
				fallbackMs: autonomy.generic.intervalMs,
				minIdleMs: autonomy.generic.minIdleMs,
			})
		if (autonomy.user.enabled)
			for (const profile of await loadProfileRecords()) {
				if (profile.id !== GLOBAL_PLAYBOOK_USER_ID)
					scopes.push({
						kind: "user",
						userId: profile.id,
						fallbackMs: autonomy.user.intervalMs,
						minIdleMs: autonomy.user.minIdleMs,
					})
			}
		return scopes
	},
	busy: (scope) =>
		defaultIsAgentBusy({
			recentChatBusyMs: scope.minIdleMs,
		}),
	run: (scope) => runAutonomyTick({ kind: scope.kind, userId: scope.userId, signal: scheduledController.signal }),
	completed: cycleCompletedAt,
})

export async function runAutonomyTick(options: AutonomyTickOptions = {}): Promise<AutonomyTickResult> {
	const kind = options.kind ?? "generic"
	const now = options.now ?? Date.now()
	const userId = kind === "generic" ? GLOBAL_PLAYBOOK_USER_ID : (options.userId ?? DEFAULT_USER_ID)
	const settings = expandSettings(options.settings ?? (await runWithUserContext(userId, () => loadSettings())))
	options.signal?.throwIfAborted()
	return runWithUserContext(userId, () => runAutonomyTickForSession({ ...options, kind, now, userId, settings }))
}

async function runAutonomyTickForSession(
	options: AutonomyTickOptions & { kind: AutonomyKind; now: number; userId: string; settings: Settings },
): Promise<AutonomyTickResult> {
	const { kind, now, userId, settings } = options
	const autonomy = normalizeAutonomySettings(settings.autonomy)
	const momentSettings = autonomy[kind]

	if (!momentSettings.enabled) {
		return { ran: false, response: null }
	}

	const isBusy =
		options.isAgentBusy ?? (() => defaultIsAgentBusy({ now, recentChatBusyMs: momentSettings.minIdleMs }))
	if (isBusy()) {
		return { ran: false, response: null }
	}

	if (!options.runTurn && !settings.defaultModel) {
		return { ran: false, response: null }
	}

	const context = await loadAutonomyContext({
		eventHandle: options.eventHandle,
		userId,
		settings,
		now,
		options,
		kind,
	})
	if (kind === "user" && !context.hasUserRelevantContext) {
		return { ran: false, response: null }
	}
	if (kind === "generic") {
		try {
			await ensureHeartbeatFile()
		} catch (err) {
			console.warn(`HEARTBEAT.md setup skipped: ${errorMessage(err)}`)
		}
	}

	try {
		options.signal?.throwIfAborted()
		// Context preparation can await I/O; foreground work may have arrived meanwhile.
		if (isBusy()) return { ran: false, response: null }
		emitAutonomyActivity(kind, "started", { scope: "autonomy", userId })
		const prompt = buildAutonomyPrompt({
			userId,
			context: [context.text, autonomyScheduleContext(kind, userId, momentSettings.intervalMs)]
				.filter(Boolean)
				.join("\n\n"),
			now,
			kind,
		})
		const runTurn = options.runTurn ?? runScheduledChatTurn
		const response = await runTurn({ kind, userId, prompt, now })
		emitAutonomyActivity(kind, "finished", { scope: "autonomy", userId })
		return { ran: true, response }
	} catch (err) {
		const message = errorMessage(err)
		emitAutonomyActivity(kind, "error", { scope: "autonomy", userId, error: message })
		throw err
	}
}

export function startAutonomy(): void {
	if (autonomyStarted) return
	autonomyStarted = true
	scheduledController = new AbortController()
	scheduler.start()
}

export async function stopAutonomy(): Promise<void> {
	autonomyStarted = false
	scheduledController.abort()
	await scheduler.stop()
}

// eslint-disable-next-line @typescript-eslint/require-await -- settings callers retain an async reload contract.
export async function reloadAutonomyTimers(): Promise<void> {
	scheduler.reload()
}

export interface AutonomyTurnInput {
	kind: AutonomyKind
	userId: string
	prompt: string
	now: number
}

interface AutonomyContext {
	text: string
	hasUserRelevantContext: boolean
}

async function loadAutonomyContext(input: {
	eventHandle?: EventHandle
	userId: string
	settings: Settings
	now: number
	options: AutonomyTickOptions
	kind: AutonomyKind
}): Promise<AutonomyContext> {
	const sessionsHandle = input.options.sessionsHandle ?? chatStore(input.userId)
	if (input.kind === "generic") {
		const seedText = await pickAutonomySeed(input.settings).catch(() => "")
		const notifications = loadAutonomyNotifications(sessionsHandle)
		const sections = [seedText ? `From your memory:\n\n${seedText}` : "", notifications].filter(
			(section): section is string => Boolean(section?.trim()),
		)
		return {
			text: sections.join("\n\n"),
			hasUserRelevantContext: false,
		}
	}
	const events = loadAutonomyEvents(input)
	const notifications = loadAutonomyNotifications(sessionsHandle)
	const sections = [events, notifications].filter((section): section is string => Boolean(section?.trim()))
	return {
		text: sections.join("\n\n") || llmString("autonomy.user.no_relevant_context"),
		hasUserRelevantContext: Boolean(events?.trim()),
	}
}

function loadAutonomyNotifications(handle?: FileChatStore): string | null {
	const notifications = loadRecentNotifications(handle)
	if (notifications.length === 0) return null
	return [
		"# Recently sent notifications",
		"These notifications were already sent to the user. Do not repeat them unless something materially changed.",
		"",
		...notifications.map(
			(notification) => `- ${formatLocalDateTime(notification.createdAt)}: ${notification.text}`,
		),
	].join("\n")
}

const SEED_SAMPLE_SIZE = 200
const SEED_SALIENCE_FLOOR = 0.05
const SEED_NEIGHBOR_PROBABILITY = 0.3
const SEED_SECOND_NEIGHBOR_PROBABILITY = 0.1

async function pickAutonomySeed(settings: Settings): Promise<string> {
	const store = createMemoryStore(settings)
	if (!store.pickRandomSeeds) return ""
	const records = await store.pickRandomSeeds(SEED_SAMPLE_SIZE, { userId: undefined })
	if (records.length === 0) return ""
	const primary = weightedPickRecords(records)
	if (!primary) return ""
	const seeds: string[] = []
	const used = new Set<string>([primary.id])
	const primaryContent = primary.content.trim()
	if (primaryContent) seeds.push(primaryContent)
	if (Math.random() < SEED_NEIGHBOR_PROBABILITY) {
		const neighbor = pickRecordNeighbor(records, primary, used)
		if (neighbor) {
			used.add(neighbor.id)
			const text = neighbor.content.trim()
			if (text) seeds.push(text)
			if (Math.random() < SEED_SECOND_NEIGHBOR_PROBABILITY / SEED_NEIGHBOR_PROBABILITY) {
				const second = pickRecordNeighbor(records, primary, used)
				if (second) {
					used.add(second.id)
					const more = second.content.trim()
					if (more) seeds.push(more)
				}
			}
		}
	}
	return seeds.join("\n\n")
}

function weightedPickRecords(records: MemoryRecord[]): MemoryRecord | null {
	if (records.length === 0) return null
	const weights = records.map(recordWeightOf)
	const total = weights.reduce((sum, w) => sum + w, 0)
	if (total <= 0) return null
	let r = Math.random() * total
	for (let i = 0; i < records.length; i++) {
		r -= weights[i]
		if (r <= 0) return records[i]
	}
	return records[records.length - 1]
}

function pickRecordNeighbor(records: MemoryRecord[], primary: MemoryRecord, exclude: Set<string>): MemoryRecord | null {
	const primaryTags = recordTagsOf(primary)
	if (primaryTags.length === 0) return null
	const primaryTagSet = new Set(primaryTags)
	const candidates = records.filter((record) => {
		if (exclude.has(record.id)) return false
		const tags = recordTagsOf(record)
		return tags.some((tag) => primaryTagSet.has(tag))
	})
	return weightedPickRecords(candidates)
}

function recordWeightOf(record: MemoryRecord): number {
	const raw = record.salience
	const value = typeof raw === "number" ? raw : NaN
	const salience = Number.isFinite(value) && value >= 0 ? value : 0.1
	return salience + SEED_SALIENCE_FLOOR
}

function recordTagsOf(record: MemoryRecord): string[] {
	const raw = record.tags
	if (!Array.isArray(raw)) return []
	return raw.filter((tag): tag is string => typeof tag === "string")
}

function loadAutonomyEvents(input: {
	eventHandle?: EventHandle
	userId: string
	settings: Settings
	now: number
	options: AutonomyTickOptions
	kind: AutonomyKind
}): string | null {
	try {
		return formatEventContext({
			eventHandle: input.eventHandle,
			now: input.now,
			includePast: false,
		})
	} catch {
		if (input.kind === "user") return null
		return null
	}
}

function buildAutonomyPrompt(input: { userId: string; context: string; now: number; kind: AutonomyKind }): string {
	const promptKey = input.kind === "user" ? "autonomy.user.prompt" : "autonomy.generic.prompt"
	return llmString(promptKey, {
		current_time: formatLocalDateTimeWithWeekday(input.now),
		user_id: input.userId,
		context: input.context.trim(),
	})
}

function autonomyScheduleContext(kind: AutonomyKind, userId: string, fallbackMs: number): string {
	const state = autonomySchedules.read({ kind, userId })
	return llmString("autonomy.rest.context", {
		scope: kind === "generic" ? "your own generic autonomy" : "your autonomy for " + userId,
		fallback_minutes: fallbackMs / 60000,
		previous_rest:
			state?.lastRestMinutes === null || state?.lastRestMinutes === undefined
				? "configured fallback"
				: `${state.lastRestMinutes} minutes`,
		previous_wake:
			state?.nextWakeAt === null || state?.nextWakeAt === undefined
				? "not yet scheduled"
				: formatLocalDateTime(state.nextWakeAt),
	})
}

async function runScheduledChatTurn(input: AutonomyTurnInput): Promise<string> {
	const sessionId = ensureAutonomySession(input.kind, input.userId, input.now)
	const scope = { kind: input.kind, userId: input.userId }
	const runId = randomUUID()
	autonomySchedules.begin(scope, runId, Date.now())
	const userMessage = appendChatMessage(sessionId, "user", input.prompt)
	if (!userMessage) throw new Error(`Scheduled chat session '${sessionId}' was not found`)
	const messages = loadChatMessages(sessionId).map((message) => ({
		role: message.role === "assistant" ? ("assistant" as const) : ("user" as const),
		content: message.content,
	}))
	const { run, completion } = startPersistentChatRun({ messages, sessionId }, runId)
	await completion
	const completedAt = cycleCompletedAt(scope, autonomySchedules.read(scope)!.cycle!)
	if (completedAt !== null) {
		const settings = expandSettings(await loadSettings())
		autonomySchedules.complete(
			scope,
			normalizeAutonomySettings(settings.autonomy)[input.kind].intervalMs,
			completedAt,
		)
	}
	if (run.status !== "done") throw new Error(run.error ?? `Scheduled chat ended with status '${run.status}'`)
	return run.assistantContent.trim()
}

function emitAutonomyActivity(
	kind: AutonomyKind,
	event: "started" | "finished" | "error",
	payload: Record<string, unknown>,
): void {
	emitActivity({ ...payload, type: `autonomy.${event}`, kind })
}
