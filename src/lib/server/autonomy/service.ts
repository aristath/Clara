import { beginAgentWork, isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import type { AppHandle } from "../core/app-db"
import { loadIdentity, type Identity } from "../core/identity"
import { loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, runWithUserContext, userDataDir } from "../core/users"
import { expandSettings } from "../core/workspace"
import { normalizeAutonomySettings, type AutonomyKind } from "$lib/autonomy-settings"
import { errorMessage, isAbortError } from "$lib/errors"
import { formatLocalDateTime } from "$lib/local-datetime"
import { createLLMClient } from "../integrations/llm"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { listSkills } from "../instructions/skills"
import { llmString } from "../llm/strings"
import { createMemoryStore } from "../memory/factory"
import { formatWorkingMemoryContext } from "../memory/working-memory"
import type { MemoryStore } from "../memory/store"
import { streamWithTools } from "../llm/tool-loop"
import { emitActivity } from "../observability/activity"
import { startRunLog, type RunLogger, type StepLogFields, type StepLogFn } from "../observability/run-logs"
import type { Settings } from "$lib/types/settings"

const AUTONOMY_MAX_TOOL_ROUNDS = 8

export interface AutonomyTickResult {
	ran: boolean
	response: string | null
}

export interface AutonomyTickOptions {
	kind?: AutonomyKind
	app?: AppHandle
	memoryStore?: MemoryStore
	now?: number
	userId?: string
	identity?: Identity
	settings?: Settings
	logger?: RunLogger | null
	isAgentBusy?: () => boolean
	runTurn?: (input: AutonomyTurnInput) => Promise<string>
}

let autonomyTimers: Partial<Record<AutonomyKind, ReturnType<typeof setInterval>>> = {}
let autonomyTimerIntervals: Partial<Record<AutonomyKind, number>> = {}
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

	const isBusy = options.isAgentBusy ?? (() => defaultIsAgentBusy({ now, recentChatBusyMs: momentSettings.minIdleMs }))
	if (isBusy()) {
		return { ran: false, response: null }
	}

	if (!options.runTurn && !settings.defaultModel) {
		return { ran: false, response: null }
	}

	const context = await loadAutonomyContext({ app: options.app, userId, settings, now, options, kind })
	if (kind === "user" && !context.hasUserRelevantContext) {
		return { ran: false, response: null }
	}
	const identity = options.identity ?? (await loadIdentity())

	const logger = options.logger === undefined
		? startRunLog(`autonomy:${kind}`, `Autonomy: ${autonomyKindLabel(kind)}`)
		: options.logger
	const finishWork = beginAgentWork("autonomy", `autonomy:${kind}:${userId}`, now)
	const controller = new AbortController()
	activeAutonomy = { controller, reason: null, kind }
	let status: "done" | "error" | "cancelled" = "done"
	try {
		emitAutonomyActivity(kind, "started", { scope: "autonomy", userId, runId: logger?.runId })
		const response = await runWithUserContext(userId, async () => {
			const prompt = buildAutonomyPrompt({ userId, context: context.text, now, identity, kind })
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
	return activeAutonomy?.reason ?? (err === undefined ? "Autonomy interrupted" : errorMessage(err, "Autonomy interrupted"))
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
				console.error(`${autonomyKindLabel(kind)} autonomy tick failed:`, error instanceof Error ? error.message : String(error))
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

export function stopAutonomyForTests(): void {
	for (const kind of ["generic", "user"] as const) {
		stopAutonomyTimer(kind)
	}
	autonomyTimers = {}
	autonomyTimerIntervals = {}
	autonomyStarted = false
	tickInProgress = null
	activeAutonomy = null
}

async function resolveMemoryStore(options: AutonomyTickOptions, settings: Settings): Promise<MemoryStore> {
	if (options.memoryStore) return options.memoryStore
	return createMemoryStore(settings)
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
	app?: AppHandle
	userId: string
	settings: Settings
	now: number
	options: AutonomyTickOptions
	kind: AutonomyKind
}): Promise<AutonomyContext> {
	const workingMemory = await loadAutonomyWorkingMemory(input)
	const sections = [
		workingMemory,
	].filter((section): section is string => Boolean(section?.trim()))
	if (input.kind === "user") {
		return {
			text: sections.join("\n\n") || llmString("autonomy.user.no_relevant_context"),
			hasUserRelevantContext: sections.length > 0,
		}
	}
	return {
		text: sections.join("\n\n") || llmString("autonomy.no_time_relevant_memories"),
		hasUserRelevantContext: false,
	}
}

async function loadAutonomyWorkingMemory(input: {
	app?: AppHandle
	userId: string
	settings: Settings
	now: number
	options: AutonomyTickOptions
	kind: AutonomyKind
}): Promise<string | null> {
	try {
		const memoryStore = await resolveMemoryStore(input.options, input.settings)
		return await formatWorkingMemoryContext(input.userId, {
			app: input.app,
			memoryStore,
			now: input.now,
			settings: input.settings,
		})
	} catch {
		if (input.kind === "generic") return llmString("autonomy.memory_unavailable")
		if (input.kind === "user") return null
		return llmString("autonomy.memory_unavailable")
	}
}

function buildAutonomyPrompt(input: {
	userId: string
	context: string
	identity: Identity
	now: number
	kind: AutonomyKind
}): string {
	const promptKey = input.kind === "user" ? "autonomy.user.prompt" : "autonomy.generic.prompt"
	const parts = [llmString(promptKey, {
		current_time: formatLocalDateTime(input.now),
		user_id: input.userId,
		context: input.context,
	})]
	const identityContext = formatIdentityContext(input.identity)
	if (identityContext) parts.push("", identityContext)
	return parts.join("\n")
}

async function runModelAutonomyTurn(input: AutonomyTurnInput, settings: Settings): Promise<string> {
	if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const mcpHandles = await getOrCreatePool(settings.mcpServers ?? [])
	const skills = await listSkills()
	let response = ""
	const profile = input.kind === "user" ? "user_autonomy" : "generic_autonomy"
	const systemPrompt = input.kind === "user"
		? llmString("autonomy.user.system_prompt")
		: llmString("autonomy.generic.system_prompt")
	for await (const chunk of streamWithTools(client, settings.defaultModel, input.prompt, mcpHandles, {
		workspace: settings.workspace,
		toolCtx: { skills: skills.length > 0 ? skills : undefined },
		toolPermissionScope: { profile, settings },
		runMode: "fast",
		maxToolRounds: AUTONOMY_MAX_TOOL_ROUNDS,
		logFn: input.logFn,
		signal: input.signal,
		systemPrompt,
	})) {
		if (chunk.kind === "done") response = chunk.result
	}
	return response.trim()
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
		parts.push(`${llmString("identity.soul_header", { path: `${userDataDir()}/identity/SOUL.md` })}\n\n${identity.soul.trim()}`)
	}
	if (identity.user.trim()) {
		parts.push(`${llmString("identity.user_header", { path: `${userDataDir()}/identity/USER.md` })}\n\n${identity.user.trim()}`)
	}
	return parts.length > 0 ? parts.join("\n\n") : null
}
