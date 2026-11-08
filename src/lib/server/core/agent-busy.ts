import { existsSync, readdirSync } from "node:fs"
import { USERS_DIR } from "./paths"
import { chatStore } from "../chat/file-store"
import { isInternalSessionMetadata } from "../chat/internal-sessions"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants"
import { DEFAULT_USER_ID, sanitizeUserId } from "./users"
import { domainQuery } from "./domain-client"

export type AgentWorkKind = "chat" | "playbook" | "autonomy" | "inner" | "review"

export interface AgentWork {
	kind: AgentWorkKind
	id: string
	startedAt: number
}

export interface AgentBusyState {
	busy: boolean
	active: AgentWork[]
	recentChat: {
		latestMessageAt: number | null
		busyUntil: number | null
		remainingMs: number
	}
}

interface AgentBusyOptions {
	now?: number
	recentChatBusyMs?: number
	latestChatMessageAt?: number | null
}

interface AgentWaitOptions {
	signal?: AbortSignal
	pollMs?: number
	now?: () => number
	recentChatBusyMs?: number
	latestChatMessageAt?: () => number | null
}

const RECENT_CHAT_BUSY_MS = 10 * 60 * 1000
const activeWork = new Map<string, AgentWork>()
const idleWaiters = new Set<() => void>()
let workSeq = 0
const workListeners = new Set<() => void>()
export function onAgentWorkChange(listener: () => void): () => void {
	workListeners.add(listener)
	return () => {
		workListeners.delete(listener)
	}
}

function abortError(): Error {
	const err = new Error("Agent idle wait aborted")
	err.name = "AbortError"
	return err
}

export function notifyAgentWorkChanged() {
	for (const listener of workListeners) listener()
	const waiters = [...idleWaiters]
	idleWaiters.clear()
	for (const wake of waiters) wake()
}

function knownUserIds(): string[] {
	const ids = new Set<string>([DEFAULT_USER_ID])
	if (!existsSync(USERS_DIR)) return [...ids]
	try {
		for (const entry of readdirSync(USERS_DIR, { withFileTypes: true })) {
			if (entry.isDirectory()) ids.add(sanitizeUserId(entry.name))
		}
	} catch {
		// Directory discovery is opportunistic; default profile still counts.
	}
	return [...ids]
}

export function latestChatMessageAt(userIds = knownUserIds()): number | null {
	let latest: number | null = null
	for (const userId of userIds) {
		try {
			let timestamp: number | null = null
			for (const chat of chatStore(userId).list()) {
				if (
					chat.metadata.id === SYSTEM_NOTIFICATIONS_SESSION_ID ||
					isInternalSessionMetadata(JSON.stringify(chat.metadata.meta))
				)
					continue
				for (const message of chat.messages)
					timestamp = Math.max(timestamp ?? 0, message.created_at, message.finalized_at ?? 0)
				// Empty, failed and cancelled turns can finish without leaving an assistant message.
				for (const value of Object.values(chat.state?.runs ?? {})) {
					const run = value as { status?: string; updatedAt?: number } | null
					if (
						run &&
						["done", "error", "cancelled", "interrupted"].includes(run.status ?? "") &&
						typeof run.updatedAt === "number" &&
						Number.isFinite(run.updatedAt)
					)
						timestamp = Math.max(timestamp ?? 0, run.updatedAt)
				}
			}
			if (timestamp !== null && (latest === null || timestamp > latest)) latest = timestamp
		} catch {
			// A broken profile database should not make scheduling crash.
		}
	}
	return latest
}

export function beginAgentWork(kind: AgentWorkKind, id: string, now = Date.now()): () => void {
	const key = `${kind}:${id}:${++workSeq}`
	activeWork.set(key, { kind, id, startedAt: now })
	notifyAgentWorkChanged()
	let finished = false
	return () => {
		if (finished) return
		finished = true
		activeWork.delete(key)
		notifyAgentWorkChanged()
	}
}

export function listLocalAgentWork(): AgentWork[] {
	return [...activeWork.values()].sort((a, b) => a.startedAt - b.startedAt)
}

export function listAgentWork(): AgentWork[] {
	const reply = domainQuery<AgentWork[]>({ domain: "chat-execution", command: "work" })
	if (reply.error) throw new Error(reply.error)
	return [...listLocalAgentWork(), ...reply.result].sort((a, b) => a.startedAt - b.startedAt)
}

export function readAgentBusyState(options: AgentBusyOptions = {}): AgentBusyState {
	const now = options.now ?? Date.now()
	const recentChatBusyMs = Math.max(0, options.recentChatBusyMs ?? RECENT_CHAT_BUSY_MS)
	const latest = "latestChatMessageAt" in options ? (options.latestChatMessageAt ?? null) : latestChatMessageAt()
	const busyUntil = latest === null ? null : latest + recentChatBusyMs
	const remainingMs = busyUntil === null ? 0 : Math.max(0, busyUntil - now)
	const active = listAgentWork()
	return {
		busy: active.some((work) => work.kind !== "inner") || remainingMs > 0,
		active,
		recentChat: {
			latestMessageAt: latest,
			busyUntil: remainingMs > 0 ? busyUntil : null,
			remainingMs,
		},
	}
}

export function isAgentBusy(options: AgentBusyOptions = {}): boolean {
	return readAgentBusyState(options).busy
}

function waitOptionsToBusyOptions(options: AgentWaitOptions, now = options.now?.() ?? Date.now()): AgentBusyOptions {
	const busyOptions: AgentBusyOptions = {
		now,
		recentChatBusyMs: options.recentChatBusyMs,
	}
	if (options.latestChatMessageAt) busyOptions.latestChatMessageAt = options.latestChatMessageAt()
	return busyOptions
}

function waitForAgentStateChange(options: AgentWaitOptions): Promise<void> {
	if (options.signal?.aborted) return Promise.reject(abortError())
	const pollMs = Math.max(1, Math.floor(options.pollMs ?? 1000))
	const now = options.now?.() ?? Date.now()
	const state = readAgentBusyState(waitOptionsToBusyOptions(options, now))
	const recentDelay = state.recentChat.busyUntil === null ? pollMs : state.recentChat.busyUntil - now
	const delay = Math.max(1, Math.min(pollMs, recentDelay))

	return new Promise((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timer)
			idleWaiters.delete(wake)
			options.signal?.removeEventListener("abort", onAbort)
		}
		const wake = () => {
			cleanup()
			resolve()
		}
		const onAbort = () => {
			cleanup()
			reject(abortError())
		}
		idleWaiters.add(wake)
		const timer = setTimeout(wake, delay)
		timer.unref?.()
		options.signal?.addEventListener("abort", onAbort, { once: true })
	})
}

export async function beginAgentWorkWhenIdle(
	kind: AgentWorkKind,
	id: string,
	options: AgentWaitOptions = {},
): Promise<() => void> {
	while (true) {
		if (options.signal?.aborted) throw abortError()
		const now = options.now?.() ?? Date.now()
		if (!isAgentBusy(waitOptionsToBusyOptions(options, now))) return beginAgentWork(kind, id, now)
		await waitForAgentStateChange(options)
	}
}
