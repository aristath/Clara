import { getAppHandle, type AppHandle, type WorkingMemory } from "../core/app-db"
import { isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import { loadSettings } from "../core/settings"
import { sendTelegramMessage } from "../integrations/telegram"
import { createMemoryStore } from "../memory/factory"
import type { MemoryStore } from "../memory/store"

const DEFAULT_HEARTBEAT_MS = 30_000

export interface HeartbeatNotifyInput {
	userId: string
	message: string
	silent: boolean
}

export interface HeartbeatNotifyResult {
	ok: boolean
	message?: string
}

export interface HeartbeatTickResult {
	notifiedMemory: WorkingMemory | null
}

export interface HeartbeatTickOptions {
	app?: AppHandle
	memoryStore?: MemoryStore
	now?: number
	isAgentBusy?: () => boolean
	notify?: (input: HeartbeatNotifyInput) => Promise<HeartbeatNotifyResult>
}

let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let tickInProgress: Promise<void> | null = null

export async function runHeartbeatTick(options: HeartbeatTickOptions = {}): Promise<HeartbeatTickResult> {
	const now = options.now ?? Date.now()
	const app = options.app ?? getAppHandle()

	if ((options.isAgentBusy ?? defaultIsAgentBusy)()) {
		return { notifiedMemory: null }
	}

	const memory = app.listDueWorkingMemories(now, 1)[0]
	if (!memory) return { notifiedMemory: null }

	const memoryStore = await resolveMemoryStore(options)
	const record = await memoryStore.get(memory.memoryId)
	const message = record?.content?.trim()
	if (!message) {
		return { notifiedMemory: app.markWorkingMemoryNotified(memory.memoryId, now) }
	}

	const result = await (options.notify ?? defaultNotify)({
		userId: memory.userId,
		message,
		silent: false,
	})
	if (!result.ok) {
		throw new Error(result.message?.trim() || "Notification was not sent")
	}
	return { notifiedMemory: app.markWorkingMemoryNotified(memory.memoryId, now) }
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

async function defaultNotify(input: HeartbeatNotifyInput): Promise<HeartbeatNotifyResult> {
	return sendTelegramMessage(input.message, {
		userId: input.userId,
		silent: input.silent,
	})
}

async function resolveMemoryStore(options: HeartbeatTickOptions): Promise<MemoryStore> {
	if (options.memoryStore) return options.memoryStore
	return createMemoryStore(await loadSettings())
}

function heartbeatIntervalMs(): number {
	const raw = Number(process.env.ASSISTANT_HEARTBEAT_MS)
	return Number.isFinite(raw) ? Math.max(1000, Math.floor(raw)) : DEFAULT_HEARTBEAT_MS
}
