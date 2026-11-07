import { conversationStateQuery } from "../chat/state-engine.ts"
import { listTopics, readTopic } from "./topics"
import { randomUUID } from "node:crypto"
import { AutonomyScheduler, type ScheduledScope } from "./scheduler"
import { autonomySchedules } from "./schedule"
import { cycleCompletedAt } from "./cycle-work"
import { readAgentBusyState } from "../core/agent-busy"
import { loadDeviceSettings, loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, loadProfiles, runWithUserContext } from "../core/users"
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
import { formatEventContext } from "../events/context"
import type { EventHandle } from "../events/store"
import { emitActivity } from "../observability/activity"
import type { Settings } from "$lib/types/settings"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { loadRecentNotifications } from "../notifications/system-channel"
import { ensureAutonomySession } from "./sessions"
import { appendChatMessage, loadChatMessages } from "../chat/sessions"
import { startPersistentChatRun } from "../chat/runner"

export interface AutonomyTickResult {
	ran: boolean
	response: string | null
}

export interface AutonomyTickOptions {
	kind?: AutonomyKind
	topic?: string
	eventHandle?: EventHandle
	now?: number
	userId?: string
	settings?: Settings
	isAgentBusy?: () => boolean
	runTurn?: (input: AutonomyTurnInput) => Promise<string>
	sessionsHandle?: FileChatStore
	signal?: AbortSignal
}

function autonomyBusy(kind: AutonomyKind, minIdleMs?: number, now = Date.now()): boolean {
	const state = readAgentBusyState({ now, recentChatBusyMs: minIdleMs })
	return conversationStateQuery("busy", { kind, state })
}

let autonomyStarted = false
let scheduledController = new AbortController()
const scheduler = new AutonomyScheduler({
	store: autonomySchedules,
	scopes: async () => {
		const settings = expandSettings(await loadSettings())
		if (settings.subconsciousEnabled === false) return []
		const autonomy = normalizeAutonomySettings(settings.autonomy)
		const scopes: ScheduledScope[] = []
		if (autonomy.generic.enabled) {
			scopes.push({
				kind: "generic",
				userId: GLOBAL_PLAYBOOK_USER_ID,
				intervalMs: autonomy.generic.intervalMs,
				minIdleMs: autonomy.generic.minIdleMs,
			})
			try {
				for (const topic of listTopics())
					scopes.push({
						kind: "generic",
						userId: GLOBAL_PLAYBOOK_USER_ID,
						topic,
						intervalMs: autonomy.generic.intervalMs,
						minIdleMs: autonomy.generic.minIdleMs,
					})
			} catch (error) {
				console.error("Autonomy topic discovery deferred:", errorMessage(error))
			}
		}
		if (autonomy.user.enabled) {
			try {
				for (const profile of await loadProfiles()) {
					if (profile.id !== GLOBAL_PLAYBOOK_USER_ID)
						scopes.push({
							kind: "user",
							userId: profile.id,
							intervalMs: autonomy.user.intervalMs,
							minIdleMs: autonomy.user.minIdleMs,
						})
				}
			} catch (error) {
				console.error("Autonomy profile discovery deferred:", errorMessage(error))
			}
		}
		return scopes
	},
	busy: (scope) => autonomyBusy(scope.kind, scope.minIdleMs),
	run: (scope) =>
		runAutonomyTick({
			kind: scope.kind,
			userId: scope.userId,
			topic: scope.topic,
			signal: scheduledController.signal,
		}),
	completed: cycleCompletedAt,
})

export async function runAutonomyTick(options: AutonomyTickOptions = {}): Promise<AutonomyTickResult> {
	const kind = options.kind ?? "generic"
	conversationStateQuery("scope", { kind, userId: options.userId, topic: options.topic })
	const now = options.now ?? Date.now()
	const userId = kind === "generic" ? GLOBAL_PLAYBOOK_USER_ID : (options.userId ?? DEFAULT_USER_ID)
	const settings = expandSettings(options.settings ?? (await runWithUserContext(userId, () => loadSettings())))
	options.signal?.throwIfAborted()
	return runWithUserContext(userId, () => runAutonomyTickForSession({ ...options, kind, now, userId, settings }))
}

async function runAutonomyTickForSession(
	options: AutonomyTickOptions & { kind: AutonomyKind; now: number; userId: string; settings: Settings },
): Promise<AutonomyTickResult> {
	const { kind, now, userId, settings, topic } = options
	if (topic !== undefined && readTopic(topic) === null) return { ran: false, response: null }
	const autonomy = normalizeAutonomySettings(settings.autonomy)
	const momentSettings = autonomy[kind]

	if (
		!momentSettings.enabled ||
		settings.subconsciousEnabled === false ||
		loadDeviceSettings().subconsciousEnabled === false
	) {
		return { ran: false, response: null }
	}

	const isBusy = options.isAgentBusy ?? (() => autonomyBusy(kind, momentSettings.minIdleMs, now))
	if (isBusy()) {
		return { ran: false, response: null }
	}

	if (!options.runTurn && !(kind === "generic" ? settings.innerVoiceModel || "subconcious" : settings.defaultModel)) {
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
	try {
		options.signal?.throwIfAborted()
		// Context preparation can await I/O; foreground work may have arrived meanwhile.
		if (
			loadDeviceSettings().subconsciousEnabled === false ||
			isBusy() ||
			(topic !== undefined && readTopic(topic) === null)
		)
			return { ran: false, response: null }
		emitAutonomyActivity(kind, "started", { scope: "autonomy", userId, topic })
		const prompt = buildAutonomyPrompt({
			userId,
			context: [context.text, autonomyScheduleContext(kind, userId, momentSettings.intervalMs, topic)]
				.filter(Boolean)
				.join("\n\n"),
			now,
			kind,
		})
		const runTurn = options.runTurn ?? runScheduledChatTurn
		const response = await runTurn({ kind, userId, prompt, now, ...(topic === undefined ? {} : { topic }) })
		emitAutonomyActivity(kind, "finished", { scope: "autonomy", userId, topic })
		return { ran: true, response }
	} catch (err) {
		const message = errorMessage(err)
		emitAutonomyActivity(kind, "error", { scope: "autonomy", userId, topic, error: message })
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
	topic?: string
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
	if (input.kind === "generic") {
		return {
			text: "",
			hasUserRelevantContext: false,
		}
	}
	const sessionsHandle = input.options.sessionsHandle ?? chatStore(input.userId)
	const events = await loadAutonomyEvents(input)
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

async function loadAutonomyEvents(input: {
	eventHandle?: EventHandle
	userId: string
	settings: Settings
	now: number
	options: AutonomyTickOptions
	kind: AutonomyKind
}): Promise<string | null> {
	try {
		return await formatEventContext({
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

function autonomyScheduleContext(kind: AutonomyKind, userId: string, intervalMs: number, topic?: string): string {
	const state = autonomySchedules.read({ kind, userId, topic })
	return llmString("autonomy.rest.context", {
		scope:
			topic !== undefined
				? `your subconscious topic: ${topic}`
				: kind === "generic"
					? "your own generic autonomy"
					: "your autonomy for " + userId,
		minimum_minutes: intervalMs / 60000,
		previous_rest:
			state?.lastRestMinutes === null || state?.lastRestMinutes === undefined
				? "configured minimum"
				: `${state.lastRestMinutes} minutes`,
		previous_wake:
			state?.nextWakeAt === null || state?.nextWakeAt === undefined
				? "not yet scheduled"
				: formatLocalDateTime(state.nextWakeAt),
	})
}

async function runScheduledChatTurn(input: AutonomyTurnInput): Promise<string> {
	const scope = { kind: input.kind, userId: input.userId, topic: input.topic }
	const previous = autonomySchedules.read(scope)
	if (previous?.cycle) throw new Error("An autonomy cycle is already in progress")
	const sessionId = ensureAutonomySession(
		input.kind,
		input.userId,
		input.now,
		chatStore(),
		previous?.completedAt,
		input.topic,
	)
	const runId = randomUUID()
	autonomySchedules.begin(scope, runId, Date.now())
	const userMessage = appendChatMessage(sessionId, "user", input.prompt)
	if (!userMessage) throw new Error(`Scheduled chat session '${sessionId}' was not found`)
	const messages = loadChatMessages(sessionId).map((message) => ({
		role: message.role === "assistant" ? ("assistant" as const) : ("user" as const),
		content: message.content,
	}))
	const { run, completion } = await startPersistentChatRun({ messages, sessionId }, runId)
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
	void emitActivity({ ...payload, type: `autonomy.${event}`, kind })
}
