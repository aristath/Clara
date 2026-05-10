import { getAppHandle, type AppHandle, type ProactiveAction } from "../core/app-db"
import { isAgentBusy as defaultIsAgentBusy } from "../core/agent-busy"
import { loadSettings } from "../core/settings"
import { sendTelegramMessage } from "../integrations/telegram"
import { createMemoryStore } from "../memory/factory"
import type { MemoryStore } from "../memory/store"
import { expireDueWorkingMemories } from "../memory/working-memory"

const DEFAULT_HEARTBEAT_MS = 30_000
const MAX_ACTION_ATTEMPTS = 3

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
	expiredMemoryIds: string[]
	action: ProactiveAction | null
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
	const memoryStore = await resolveMemoryStore(options)
	const expiredMemoryIds = await expireDueWorkingMemories({ app, memoryStore, now })

	if ((options.isAgentBusy ?? defaultIsAgentBusy)()) {
		return { expiredMemoryIds, action: null }
	}

	const action = app.claimDueProactiveAction(now)
	if (!action) return { expiredMemoryIds, action: null }

	try {
		await executeProactiveAction(action, options.notify ?? defaultNotify)
		return {
			expiredMemoryIds,
			action: app.completeProactiveAction(action.id, now),
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		const retryAt = shouldRetryAction(action, error) ? now + retryDelayMs(action.attempts) : null
		return {
			expiredMemoryIds,
			action: app.failProactiveAction(action.id, message, retryAt, now),
		}
	}
}

export function startProactiveHeartbeat(): void {
	if (heartbeatTimer) return
	const intervalMs = heartbeatIntervalMs()
	const tick = () => {
		if (tickInProgress) return
		tickInProgress = runHeartbeatTick()
			.then(() => undefined)
			.catch((error: unknown) => {
				console.error("Proactive heartbeat failed:", error instanceof Error ? error.message : String(error))
			})
			.finally(() => {
				tickInProgress = null
			})
	}
	tick()
	heartbeatTimer = setInterval(tick, intervalMs)
	heartbeatTimer.unref?.()
}

export function stopProactiveHeartbeatForTests(): void {
	if (heartbeatTimer) clearInterval(heartbeatTimer)
	heartbeatTimer = null
	tickInProgress = null
}

async function executeProactiveAction(
	action: ProactiveAction,
	notify: (input: HeartbeatNotifyInput) => Promise<HeartbeatNotifyResult>,
): Promise<void> {
	if (action.kind !== "notify") throw new PermanentActionError(`Unsupported proactive action kind: ${action.kind}`)
	const payload = actionPayload(action)
	const message = typeof payload.message === "string" ? payload.message.trim() : ""
	if (!message) throw new PermanentActionError("Notify action payload must include a non-empty message")
	const result = await notify({
		userId: action.userId,
		message,
		silent: payload.silent === true,
	})
	if (!result.ok) throw new Error(result.message?.trim() || "Notification was not sent")
}

async function defaultNotify(input: HeartbeatNotifyInput): Promise<HeartbeatNotifyResult> {
	return sendTelegramMessage(input.message, {
		userId: input.userId,
		silent: input.silent,
	})
}

function actionPayload(action: ProactiveAction): Record<string, unknown> {
	return typeof action.payload === "object" && action.payload !== null && !Array.isArray(action.payload)
		? action.payload as Record<string, unknown>
		: {}
}

function shouldRetryAction(action: ProactiveAction, error: unknown): boolean {
	return !(error instanceof PermanentActionError) && action.attempts < MAX_ACTION_ATTEMPTS
}

function retryDelayMs(attempts: number): number {
	return Math.min(15 * 60_000, 60_000 * 2 ** Math.max(0, attempts - 1))
}

async function resolveMemoryStore(options: HeartbeatTickOptions): Promise<MemoryStore> {
	if (options.memoryStore) return options.memoryStore
	return createMemoryStore(await loadSettings())
}

function heartbeatIntervalMs(): number {
	const raw = Number(process.env.PROACTIVE_HEARTBEAT_MS)
	return Number.isFinite(raw) ? Math.max(1000, Math.floor(raw)) : DEFAULT_HEARTBEAT_MS
}

class PermanentActionError extends Error {}
