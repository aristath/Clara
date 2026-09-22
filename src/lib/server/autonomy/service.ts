import { beginAgentWork, isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import { loadIdentity, type Identity } from "../core/identity"
import { loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { expandSettings } from "../core/workspace"
import {
	errorMessage,
	formatLocalDateTime,
	formatLocalDateTimeWithWeekday,
	isAbortError,
	normalizeAutonomySettings,
	type AutonomyKind,
} from "@clara/shared"
import { createLLMClient } from "../integrations/llm"
import { acquireMcpPool } from "../integrations/mcp-pool"
import { listSkills } from "../instructions/skills"
import { llmString } from "../llm/strings"
import { createMemoryStore } from "../memory/factory"
import { formatEventContext } from "../events/context"
import type { MemoryRecord } from "../memory/store"
import type { EventHandle } from "../events/store"
import { streamWithTools } from "../llm/tool-loop"
import { emitActivity } from "../observability/activity"
import { startRunLog, type RunLogger, type StepLogFields, type StepLogFn } from "../observability/run-logs"
import type { Settings } from "$lib/types/settings"
import { getSessionsHandle } from "../core/user-db"
import { loadRecentNotifications } from "../notifications/system-channel"
import { ensureHeartbeatFile, loadHeartbeatInstructions } from "./heartbeat"

const AUTONOMY_MAX_TOOL_ROUNDS = 8

export interface AutonomyTickResult {
	ran: boolean
	response: string | null
}

export interface AutonomyTickOptions {
	kind?: AutonomyKind
	eventHandle?: EventHandle
	now?: number
	userId?: string
	identity?: Identity
	settings?: Settings
	logger?: RunLogger | null
	isAgentBusy?: () => boolean
	runTurn?: (input: AutonomyTurnInput) => Promise<string>
	sessionsHandle?: ReturnType<typeof getSessionsHandle>
	heartbeatInstructions?: string
}

const autonomyTimers: Partial<Record<AutonomyKind, ReturnType<typeof setInterval>>> = {}
const autonomyTimerIntervals: Partial<Record<AutonomyKind, number>> = {}
let autonomyStarted = false
let tickInProgress: Promise<void> | null = null
let activeAutonomy: { controller: AbortController; reason: string | null; kind: AutonomyKind } | null = null

export async function runAutonomyTick(options: AutonomyTickOptions = {}): Promise<AutonomyTickResult> {
	const kind = options.kind ?? "generic"
	const now = options.now ?? Date.now()
	const userId = options.userId ?? DEFAULT_USER_ID
	const settings = expandSettings(options.settings ?? (await loadSettings()))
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
	const identity = options.identity ?? loadIdentity()
	const heartbeatInstructions =
		kind === "generic" ? (options.heartbeatInstructions ?? (await loadHeartbeatForAutonomy())) : ""

	const logger =
		options.logger === undefined
			? startRunLog(`autonomy:${kind}`, `Autonomy: ${autonomyKindLabel(kind)}`)
			: options.logger
	const finishWork = beginAgentWork("autonomy", `autonomy:${kind}:${userId}`, now)
	const controller = new AbortController()
	activeAutonomy = { controller, reason: null, kind }
	let status: "done" | "error" | "cancelled" = "done"
	try {
		emitAutonomyActivity(kind, "started", { scope: "autonomy", userId, runId: logger?.runId })
		const response = await runWithUserContext(userId, async () => {
			const prompt = buildAutonomyPrompt({
				userId,
				context: context.text,
				now,
				identity,
				kind,
				heartbeatInstructions,
			})
			logAutonomy(logger, "user_prompt", prompt)
			const runTurn = options.runTurn ?? ((input: AutonomyTurnInput) => runModelAutonomyTurn(input, settings))
			return runTurn({
				kind,
				userId,
				prompt,
				now,
				signal: controller.signal,
				logFn: autonomyLogFn(logger),
			})
		})
		if (controller.signal.aborted) {
			status = "cancelled"
			const reason = autonomyInterruptReason()
			logAutonomy(logger, "step_cancelled", reason)
			emitAutonomyActivity(kind, "cancelled", { scope: "autonomy", userId, runId: logger?.runId, reason })
			return { ran: true, response: null }
		}
		emitAutonomyActivity(kind, "finished", { scope: "autonomy", userId, runId: logger?.runId })
		return { ran: true, response }
	} catch (err) {
		if (controller.signal.aborted || isAbortError(err)) {
			status = "cancelled"
			const reason = autonomyInterruptReason(err)
			logAutonomy(logger, "step_cancelled", reason)
			emitAutonomyActivity(kind, "cancelled", { scope: "autonomy", userId, runId: logger?.runId, reason })
			return { ran: true, response: null }
		}
		status = "error"
		const message = errorMessage(err)
		logAutonomy(logger, "step_error", message)
		emitAutonomyActivity(kind, "error", { scope: "autonomy", userId, runId: logger?.runId, error: message })
		throw err
	} finally {
		if (activeAutonomy?.controller === controller) activeAutonomy = null
		finishWork()
		await finishAutonomyLog(logger, status)
	}
}

export function interruptAutonomy(reason = "Autonomy interrupted"): boolean {
	if (!activeAutonomy || activeAutonomy.controller.signal.aborted) return false
	activeAutonomy.reason = reason
	activeAutonomy.controller.abort()
	return true
}

function autonomyInterruptReason(err?: unknown): string {
	return (
		activeAutonomy?.reason ??
		(err === undefined ? "Autonomy interrupted" : errorMessage(err, "Autonomy interrupted"))
	)
}

export function startAutonomy(): void {
	if (autonomyStarted) return
	autonomyStarted = true
	void startAutonomyTimers().catch((error: unknown) => {
		console.error("Autonomy startup failed:", error instanceof Error ? error.message : String(error))
		autonomyStarted = false
	})
}

export async function reloadAutonomyTimers(): Promise<void> {
	if (!autonomyStarted) return
	await startAutonomyTimers()
}

async function startAutonomyTimers(): Promise<void> {
	const settings = expandSettings(await loadSettings())
	const autonomy = normalizeAutonomySettings(settings.autonomy)
	for (const kind of ["generic", "user"] as const) {
		const momentSettings = autonomy[kind]
		if (!momentSettings.enabled) {
			stopAutonomyTimer(kind)
			continue
		}
		if (autonomyTimers[kind] && autonomyTimerIntervals[kind] === momentSettings.intervalMs) continue
		stopAutonomyTimer(kind)
		startAutonomyTimer(kind, momentSettings.intervalMs)
	}
}

function startAutonomyTimer(kind: AutonomyKind, intervalMs: number): void {
	const tick = () => {
		if (tickInProgress) {
			return
		}
		tickInProgress = runAutonomyTick({ kind })
			.then(() => undefined)
			.catch((error: unknown) => {
				console.error(
					`${autonomyKindLabel(kind)} autonomy tick failed:`,
					error instanceof Error ? error.message : String(error),
				)
			})
			.finally(() => {
				tickInProgress = null
			})
	}
	autonomyTimers[kind] = setInterval(tick, intervalMs)
	autonomyTimerIntervals[kind] = intervalMs
	autonomyTimers[kind]?.unref?.()
}

function stopAutonomyTimer(kind: AutonomyKind): void {
	const timer = autonomyTimers[kind]
	if (timer) clearInterval(timer)
	delete autonomyTimers[kind]
	delete autonomyTimerIntervals[kind]
}

export interface AutonomyTurnInput {
	kind: AutonomyKind
	userId: string
	prompt: string
	now: number
	signal: AbortSignal
	logFn?: StepLogFn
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
	const sessionsHandle = input.options.sessionsHandle ?? getSessionsHandle(input.userId)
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

function loadAutonomyNotifications(handle?: ReturnType<typeof getSessionsHandle>): string | null {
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

function buildAutonomyPrompt(input: {
	userId: string
	context: string
	identity: Identity
	now: number
	kind: AutonomyKind
	heartbeatInstructions: string
}): string {
	const promptKey = input.kind === "user" ? "autonomy.user.prompt" : "autonomy.generic.prompt"
	const contextParts: string[] = []
	if (input.kind === "generic" && input.heartbeatInstructions.trim()) {
		contextParts.push(`${llmString("autonomy.heartbeat_header")}\n\n${input.heartbeatInstructions.trim()}`)
	}
	if (input.context.trim()) contextParts.push(input.context.trim())
	const parts = [
		llmString(promptKey, {
			current_time: formatLocalDateTimeWithWeekday(input.now),
			user_id: input.userId,
			context: contextParts.join("\n\n"),
		}),
	]
	const identityContext = formatIdentityContext(input.identity)
	if (identityContext) parts.push("", identityContext)
	return parts.join("\n")
}

async function loadHeartbeatForAutonomy(): Promise<string> {
	try {
		await ensureHeartbeatFile()
		return await loadHeartbeatInstructions()
	} catch (err) {
		console.warn(`HEARTBEAT.md lookup skipped: ${errorMessage(err)}`)
		return ""
	}
}

async function runModelAutonomyTurn(input: AutonomyTurnInput, settings: Settings): Promise<string> {
	if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const mcpLease = await acquireMcpPool(settings.mcpServers ?? [])
	try {
		const skills = await listSkills()
		let response = ""
		const systemPrompt =
			input.kind === "user"
				? llmString("autonomy.user.system_prompt")
				: llmString("autonomy.generic.system_prompt")
		for await (const chunk of streamWithTools(client, settings.defaultModel, input.prompt, mcpLease, {
			workspace: settings.workspace,
			toolCtx: { skills: skills.length > 0 ? skills : undefined },
			toolPermissionScope: { profile: "autonomy", settings },
			mcpServers: settings.mcpServers ?? [],
			runMode: "fast",
			maxToolRounds: AUTONOMY_MAX_TOOL_ROUNDS,
			logFn: input.logFn,
			signal: input.signal,
			systemPrompt,
		})) {
			if (chunk.kind === "done") response = chunk.result
		}
		return response.trim()
	} finally {
		await mcpLease.release()
	}
}

function autonomyKindLabel(kind: AutonomyKind): string {
	return kind === "user" ? "User" : "Generic"
}

function emitAutonomyActivity(
	kind: AutonomyKind,
	event: "started" | "finished" | "cancelled" | "error",
	payload: Record<string, unknown>,
): void {
	emitActivity({ ...payload, type: `autonomy.${event}`, kind })
}

function autonomyLogFn(logger: RunLogger | null): StepLogFn | undefined {
	if (!logger) return undefined
	return (eventType, toolName, content) => {
		writeAutonomyLog(logger, {
			eventType,
			stepId: "turn",
			stepLabel: "Autonomy",
			toolName,
			content,
		})
	}
}

function logAutonomy(logger: RunLogger | null, eventType: string, content: string): void {
	writeAutonomyLog(logger, {
		eventType,
		stepId: "turn",
		stepLabel: "Autonomy",
		content,
	})
}

function writeAutonomyLog(logger: RunLogger | null, fields: StepLogFields): void {
	if (!logger) return
	try {
		logger.log(fields)
	} catch (err) {
		console.error("Autonomy log write failed:", err instanceof Error ? err.message : String(err))
	}
}

async function finishAutonomyLog(logger: RunLogger | null, status: "done" | "error" | "cancelled"): Promise<void> {
	if (!logger) return
	try {
		await logger.finish(status)
	} catch (err) {
		console.error("Autonomy log finalization failed:", err instanceof Error ? err.message : String(err))
	}
}

function formatIdentityContext(identity: Identity): string | null {
	const parts: string[] = []
	if (identity.soul.trim()) {
		parts.push(`${llmString("identity.soul_header")}\n\n${identity.soul.trim()}`)
	}
	if (identity.user.trim()) {
		parts.push(`${llmString("identity.user_header")}\n\n${identity.user.trim()}`)
	}
	return parts.length > 0 ? parts.join("\n\n") : null
}
