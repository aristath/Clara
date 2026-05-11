import { beginAgentWork, isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import type { AppHandle } from "../core/app-db"
import { loadSettings } from "../core/settings"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { expandSettings } from "../core/workspace"
import { createLLMClient } from "../integrations/llm"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { listSkills } from "../instructions/skills"
import { createMemoryStore } from "../memory/factory"
import { formatWorkingMemoryContext } from "../memory/working-memory"
import type { MemoryStore } from "../memory/store"
import { streamWithTools } from "../llm/tool-loop"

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
	const finishWork = beginAgentWork("heartbeat", `heartbeat:${userId}`, now)
	try {
		const response = await runWithUserContext(userId, async () => {
			const memoryStore = await resolveMemoryStore(options)
			const prompt = await buildHeartbeatPrompt({ app: options.app, userId, memoryStore, now })
			return (options.runTurn ?? runModelHeartbeatTurn)({ userId, prompt, now })
		})
		return { ran: true, response }
	} finally {
		finishWork()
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
}

async function buildHeartbeatPrompt(input: {
	app?: AppHandle
	userId: string
	memoryStore: MemoryStore
	now: number
}): Promise<string> {
	const settings = expandSettings(await loadSettings())
	const workingMemory = await formatWorkingMemoryContext(input.userId, {
		app: input.app,
		memoryStore: input.memoryStore,
		now: input.now,
		settings,
	})

	return [
		"# Heartbeat",
		"This is Clara's periodic idle heartbeat. It is not a user request and it may require no action.",
		`Current time: ${new Date(input.now).toISOString()}`,
		`Current user: ${input.userId}`,
		"",
		"Use your judgment and the available tools. You may notify the user, remember something, inspect local context, or simply do nothing.",
		"Contact the user only when the timing or context makes it genuinely useful.",
		"",
		workingMemory ?? "# Working Memory\nNo active working memories in the configured rolling window.",
	].join("\n")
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
