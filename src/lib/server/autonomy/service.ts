import { beginAgentWork, isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import type { AppHandle } from "../core/app-db"
import { loadIdentity, type Identity } from "../core/identity"
import { loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, runWithUserContext, userDataDir } from "../core/users"
import { expandSettings } from "../core/workspace"
import { errorMessage, isAbortError } from "$lib/errors"
import { formatLocalDateTime } from "$lib/local-datetime"
import { createLLMClient } from "../integrations/llm"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { listSkills } from "../instructions/skills"
import { createMemoryStore } from "../memory/factory"
import { formatWorkingMemoryContext } from "../memory/working-memory"
import type { MemoryStore } from "../memory/store"
import { streamWithTools } from "../llm/tool-loop"
import { emitActivity } from "../observability/activity"
import { startRunLog, type RunLogger, type StepLogFields, type StepLogFn } from "../observability/run-logs"
import type { Settings } from "$lib/types/settings"

const DEFAULT_AUTONOMY_INTERVAL_MS = 5 * 60_000
const AUTONOMY_MAX_TOOL_ROUNDS = 8

export interface AutonomyTickResult {
	ran: boolean
	response: string | null
}

export interface AutonomyTickOptions {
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

let autonomyTimer: ReturnType<typeof setInterval> | null = null
let tickInProgress: Promise<void> | null = null
let activeAutonomy: { controller: AbortController; reason: string | null } | null = null

export async function runAutonomyTick(options: AutonomyTickOptions = {}): Promise<AutonomyTickResult> {
	const now = options.now ?? Date.now()

	if ((options.isAgentBusy ?? defaultIsAgentBusy)()) {
		return { ran: false, response: null }
	}

	const userId = options.userId ?? DEFAULT_USER_ID
	const settings = expandSettings(options.settings ?? (await loadSettings()))
	if (!options.runTurn && !settings.defaultModel) {
		return { ran: false, response: null }
	}

	const logger = options.logger === undefined ? startRunLog("autonomy", "Autonomy") : options.logger
	const finishWork = beginAgentWork("autonomy", `autonomy:${userId}`, now)
	const controller = new AbortController()
	activeAutonomy = { controller, reason: null }
	let status: "done" | "error" | "cancelled" = "done"
	try {
		emitActivity({ type: "autonomy.started", scope: "autonomy", userId, runId: logger?.runId })
		const response = await runWithUserContext(userId, async () => {
			const identity = options.identity ?? (await loadIdentity())
			const workingMemory = await loadAutonomyWorkingMemory({ app: options.app, userId, settings, now, logger, options })
			const prompt = buildAutonomyPrompt({ userId, workingMemory, now, identity })
			logAutonomy(logger, "user_prompt", prompt)
			const runTurn = options.runTurn ?? ((input: AutonomyTurnInput) => runModelAutonomyTurn(input, settings))
			return runTurn({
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
			emitActivity({ type: "autonomy.cancelled", scope: "autonomy", userId, runId: logger?.runId, reason })
			return { ran: true, response: null }
		}
		emitActivity({ type: "autonomy.finished", scope: "autonomy", userId, runId: logger?.runId })
		return { ran: true, response }
	} catch (err) {
		if (controller.signal.aborted || isAbortError(err)) {
			status = "cancelled"
			const reason = autonomyInterruptReason(err)
			logAutonomy(logger, "step_cancelled", reason)
			emitActivity({ type: "autonomy.cancelled", scope: "autonomy", userId, runId: logger?.runId, reason })
			return { ran: true, response: null }
		}
		status = "error"
		const message = errorMessage(err)
		logAutonomy(logger, "step_error", message)
		emitActivity({ type: "autonomy.error", scope: "autonomy", userId, runId: logger?.runId, error: message })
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
	if (autonomyTimer) return
	const intervalMs = autonomyIntervalMs()
	const tick = () => {
		if (tickInProgress) return
		tickInProgress = runAutonomyTick()
			.then(() => undefined)
			.catch((error: unknown) => {
				console.error("Autonomy tick failed:", error instanceof Error ? error.message : String(error))
			})
			.finally(() => {
				tickInProgress = null
			})
	}
	tick()
	autonomyTimer = setInterval(tick, intervalMs)
	autonomyTimer.unref?.()
}

export function stopAutonomyForTests(): void {
	if (autonomyTimer) clearInterval(autonomyTimer)
	autonomyTimer = null
	tickInProgress = null
}

async function resolveMemoryStore(options: AutonomyTickOptions, settings: Settings): Promise<MemoryStore> {
	if (options.memoryStore) return options.memoryStore
	return createMemoryStore(settings)
}

export interface AutonomyTurnInput {
	userId: string
	prompt: string
	now: number
	signal: AbortSignal
	logFn?: StepLogFn
}

async function loadAutonomyWorkingMemory(input: {
	app?: AppHandle
	userId: string
	settings: Settings
	now: number
	logger: RunLogger | null
	options: AutonomyTickOptions
}): Promise<string> {
	try {
		const memoryStore = await resolveMemoryStore(input.options, input.settings)
		return await formatWorkingMemoryContext(input.userId, {
			app: input.app,
			memoryStore,
			now: input.now,
			settings: input.settings,
		}) ?? "# Working Memory\nNo active working memories in the configured rolling window."
	} catch (err) {
		const message = errorMessage(err)
		logAutonomy(input.logger, "context_error", `Working memory context unavailable: ${message}`)
		return "# Working Memory\nWorking memory context is currently unavailable."
	}
}

function buildAutonomyPrompt(input: {
	userId: string
	workingMemory: string
	identity: Identity
	now: number
}): string {
	const parts = [
		"# Autonomy",
		"This is Clara's periodic idle autonomy moment. It is not a user request and it may require no action.",
		`Current time: ${formatLocalDateTime(input.now)}`,
		`Current user: ${input.userId}`,
		"",
		"Use your judgment and the available tools. You may notify the user, remember something, inspect local context, or simply do nothing.",
		"Contact the user only when the timing or context makes it genuinely useful.",
		"Do not store a working memory merely to record that this autonomy check happened, that no action was needed, or that you did not notify the user.",
		"Working memories are for meaningful future-relevant state: intentions, decisions, discoveries, promises, open loops, projects, or user-relevant context.",
		"",
		input.workingMemory,
	]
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
	for await (const chunk of streamWithTools(client, settings.defaultModel, input.prompt, mcpHandles, {
		workspace: settings.workspace,
		toolCtx: { skills: skills.length > 0 ? skills : undefined },
		runMode: "fast",
		maxToolRounds: AUTONOMY_MAX_TOOL_ROUNDS,
		logFn: input.logFn,
		signal: input.signal,
		systemPrompt: "You are Clara Oswald, a proactive local assistant. An autonomy moment is a quiet background moment to notice whether anything useful should happen.",
	})) {
		if (chunk.kind === "done") response = chunk.result
	}
	return response.trim()
}

function autonomyIntervalMs(): number {
	const raw = Number(process.env.ASSISTANT_AUTONOMY_INTERVAL_MS)
	return Number.isFinite(raw) ? Math.max(1000, Math.floor(raw)) : DEFAULT_AUTONOMY_INTERVAL_MS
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
		parts.push(`# SOUL.md - your identity (stored at ${userDataDir()}/identity/SOUL.md; use this exact path to read or edit it)\n\n${identity.soul.trim()}`)
	}
	if (identity.user.trim()) {
		parts.push(`# USER.md - what you know about the user (stored at ${userDataDir()}/identity/USER.md; use this exact path to read or edit it)\n\n${identity.user.trim()}`)
	}
	return parts.length > 0 ? parts.join("\n\n") : null
}
