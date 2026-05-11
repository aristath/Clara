import { beginAgentWork, isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import type { AppHandle } from "../core/app-db"
import { loadIdentity, type Identity } from "../core/identity"
import { loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, runWithUserContext, userDataDir } from "../core/users"
import { expandSettings } from "../core/workspace"
import { createLLMClient } from "../integrations/llm"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { listSkills } from "../instructions/skills"
import { createMemoryStore } from "../memory/factory"
import { formatWorkingMemoryContext } from "../memory/working-memory"
import type { MemoryStore } from "../memory/store"
import { streamWithTools } from "../llm/tool-loop"
import { emitActivity } from "../observability/activity"
import { startRunLog, type RunLogger, type StepLogFields, type StepLogFn } from "../observability/run-logs"

const DEFAULT_HEARTBEAT_MS = 5 * 60_000
const HEARTBEAT_MAX_TOOL_ROUNDS = 8

export interface HeartbeatTickResult {
	ran: boolean
	response: string | null
}

export interface HeartbeatTickOptions {
	app?: AppHandle
	memoryStore?: MemoryStore
	now?: number
	userId?: string
	identity?: Identity
	logger?: RunLogger | null
	isAgentBusy?: () => boolean
	runTurn?: (input: HeartbeatTurnInput) => Promise<string>
}

let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let tickInProgress: Promise<void> | null = null

export async function runHeartbeatTick(options: HeartbeatTickOptions = {}): Promise<HeartbeatTickResult> {
	const now = options.now ?? Date.now()

	if ((options.isAgentBusy ?? defaultIsAgentBusy)()) {
		return { ran: false, response: null }
	}

	const userId = options.userId ?? DEFAULT_USER_ID
	const logger = options.logger === undefined ? startRunLog("heartbeat", "Heartbeat") : options.logger
	const finishWork = beginAgentWork("heartbeat", `heartbeat:${userId}`, now)
	let status: "done" | "error" = "done"
	try {
		emitActivity({ type: "heartbeat.started", scope: "heartbeat", userId, runId: logger?.runId })
		const response = await runWithUserContext(userId, async () => {
			const memoryStore = await resolveMemoryStore(options)
			const identity = options.identity ?? (await loadIdentity())
			const prompt = await buildHeartbeatPrompt({ app: options.app, userId, memoryStore, now, identity })
			logHeartbeat(logger, "user_prompt", prompt)
			return (options.runTurn ?? runModelHeartbeatTurn)({
				userId,
				prompt,
				now,
				logFn: heartbeatLogFn(logger),
			})
		})
		emitActivity({ type: "heartbeat.finished", scope: "heartbeat", userId, runId: logger?.runId })
		return { ran: true, response }
	} catch (err) {
		status = "error"
		const message = err instanceof Error ? err.message : String(err)
		logHeartbeat(logger, "step_error", message)
		emitActivity({ type: "heartbeat.error", scope: "heartbeat", userId, runId: logger?.runId, error: message })
		throw err
	} finally {
		finishWork()
		await finishHeartbeatLog(logger, status)
	}
}

export function startHeartbeat(): void {
	if (heartbeatTimer) return
	const intervalMs = heartbeatIntervalMs()
	const tick = () => {
		if (tickInProgress) return
		tickInProgress = runHeartbeatTick()
			.then(() => undefined)
			.catch((error: unknown) => {
				console.error("Heartbeat failed:", error instanceof Error ? error.message : String(error))
			})
			.finally(() => {
				tickInProgress = null
			})
	}
	tick()
	heartbeatTimer = setInterval(tick, intervalMs)
	heartbeatTimer.unref?.()
}

export function stopHeartbeatForTests(): void {
	if (heartbeatTimer) clearInterval(heartbeatTimer)
	heartbeatTimer = null
	tickInProgress = null
}

async function resolveMemoryStore(options: HeartbeatTickOptions): Promise<MemoryStore> {
	if (options.memoryStore) return options.memoryStore
	return createMemoryStore(await loadSettings())
}

export interface HeartbeatTurnInput {
	userId: string
	prompt: string
	now: number
	logFn?: StepLogFn
}

async function buildHeartbeatPrompt(input: {
	app?: AppHandle
	userId: string
	memoryStore: MemoryStore
	identity: Identity
	now: number
}): Promise<string> {
	const settings = expandSettings(await loadSettings())
	const workingMemory = await formatWorkingMemoryContext(input.userId, {
		app: input.app,
		memoryStore: input.memoryStore,
		now: input.now,
		settings,
	})

	const parts = [
		"# Heartbeat",
		"This is Clara's periodic idle heartbeat. It is not a user request and it may require no action.",
		`Current time: ${new Date(input.now).toISOString()}`,
		`Current user: ${input.userId}`,
		"",
		"Use your judgment and the available tools. You may notify the user, remember something, inspect local context, or simply do nothing.",
		"Contact the user only when the timing or context makes it genuinely useful.",
		"",
		workingMemory ?? "# Working Memory\nNo active working memories in the configured rolling window.",
	]
	const identityContext = formatIdentityContext(input.identity)
	if (identityContext) parts.push("", identityContext)
	return parts.join("\n")
}

async function runModelHeartbeatTurn(input: HeartbeatTurnInput): Promise<string> {
	const settings = expandSettings(await loadSettings())
	if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const mcpHandles = await getOrCreatePool(settings.mcpServers ?? [])
	const skills = await listSkills()
	let response = ""
	for await (const chunk of streamWithTools(client, settings.defaultModel, input.prompt, mcpHandles, {
		workspace: settings.workspace,
		toolCtx: { skills: skills.length > 0 ? skills : undefined },
		runMode: "fast",
		maxToolRounds: HEARTBEAT_MAX_TOOL_ROUNDS,
		logFn: input.logFn,
		systemPrompt: "You are Clara Oswald, a proactive local assistant. A heartbeat is a quiet background moment to notice whether anything useful should happen.",
	})) {
		if (chunk.kind === "done") response = chunk.result
	}
	return response.trim()
}

function heartbeatIntervalMs(): number {
	const raw = Number(process.env.ASSISTANT_HEARTBEAT_MS)
	return Number.isFinite(raw) ? Math.max(1000, Math.floor(raw)) : DEFAULT_HEARTBEAT_MS
}

function heartbeatLogFn(logger: RunLogger | null): StepLogFn | undefined {
	if (!logger) return undefined
	return (eventType, toolName, content) => {
		writeHeartbeatLog(logger, {
			eventType,
			stepId: "pulse",
			stepLabel: "Heartbeat",
			toolName,
			content,
		})
	}
}

function logHeartbeat(logger: RunLogger | null, eventType: string, content: string): void {
	writeHeartbeatLog(logger, {
		eventType,
		stepId: "pulse",
		stepLabel: "Heartbeat",
		content,
	})
}

function writeHeartbeatLog(logger: RunLogger | null, fields: StepLogFields): void {
	if (!logger) return
	try {
		logger.log(fields)
	} catch (err) {
		console.error("Heartbeat log write failed:", err instanceof Error ? err.message : String(err))
	}
}

async function finishHeartbeatLog(logger: RunLogger | null, status: "done" | "error"): Promise<void> {
	if (!logger) return
	try {
		await logger.finish(status)
	} catch (err) {
		console.error("Heartbeat log finalization failed:", err instanceof Error ? err.message : String(err))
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
