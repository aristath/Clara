import type { TodoOutbox } from "../todos/outbox"
import type { Database as DatabaseType } from "better-sqlite3"
import { errorMessage } from "@clara/shared"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { getEventHandle } from "$lib/server/events/store"
import { getTodoHandle } from "$lib/server/todos/store"
import { evaluateAutomationEvent, type AutomationEvent, type AutomationEvaluationResult } from "./evaluator"
import {
	ensureAutomationEventOutbox,
	markAutomationEventDelivered,
	markAutomationEventFailed,
	nextAutomationEventAttemptAt,
	pendingAutomationEvents,
	pruneAutomationEventOutbox,
	subscribeAutomationEventWake,
} from "./event-outbox"
import { reconcileAutomationPhoneCommandRuns } from "./phone-command-runs"

type DispatcherTimer = ReturnType<typeof setTimeout>

export type AutomationEventSource =
	| { name: string; db: DatabaseType }
	| { name: string; outbox: Pick<TodoOutbox, "pending" | "nextAttemptAt" | "delivered" | "failed" | "prune"> }

export interface AutomationEventDispatcherDependencies {
	sources: () => AutomationEventSource[]
	evaluate: (event: AutomationEvent) => Promise<AutomationEvaluationResult>
	now: () => number
	setTimer: (callback: () => void, delayMs: number) => DispatcherTimer
	clearTimer: (timer: DispatcherTimer) => void
	pollMs: number
	retentionMs: number
	onError: (message: string) => void
	reconcileCommands: (now: number) => { expired: number; settled: number }
}

export interface AutomationEventDispatcher {
	start(): Promise<void>
	stop(): Promise<void>
	wake(): Promise<void>
	drainNow(): Promise<void>
}

const DEFAULT_POLL_MS = 30_000
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60_000
const BATCH_SIZE = 100

export function createAutomationEventDispatcher(
	input: Partial<AutomationEventDispatcherDependencies> = {},
): AutomationEventDispatcher {
	const deps = dispatcherDependencies(input)
	let active = false
	let draining: Promise<void> | null = null
	let wakeRequested = false
	let timer: DispatcherTimer | null = null
	let unsubscribe: (() => void) | null = null

	function clearScheduledTimer(): void {
		if (!timer) return
		deps.clearTimer(timer)
		timer = null
	}

	function arm(sources: AutomationEventSource[], now: number, immediate: boolean): void {
		if (!active) return
		clearScheduledTimer()
		let delay = immediate ? 1 : deps.pollMs
		for (const source of sources) {
			try {
				const next =
					"outbox" in source ? source.outbox.nextAttemptAt() : nextAutomationEventAttemptAt(source.db)
				if (next !== null) delay = Math.min(delay, Math.max(1, next - now))
			} catch (cause) {
				deps.onError(`Automation outbox ${source.name} could not be scheduled: ${errorMessage(cause)}`)
			}
		}
		timer = deps.setTimer(() => void drain(), delay)
		timer.unref?.()
	}

	function drain(): Promise<void> {
		if (!active) return Promise.resolve()
		if (draining) {
			wakeRequested = true
			return draining
		}
		// Attach the drain handle before evaluation can emit events or stop us.
		draining = Promise.resolve()
			.then(drainBatch)
			.finally(() => {
				draining = null
			})
		return draining
	}

	async function drainBatch(): Promise<void> {
		if (!active) return
		clearScheduledTimer()
		let batchWasFull = false
		const sources = deps.sources()
		try {
			const now = validTime(deps.now())
			try {
				deps.reconcileCommands(now)
			} catch (cause) {
				deps.onError(`Automation phone commands could not be reconciled: ${errorMessage(cause)}`)
			}
			for (const source of sources) {
				try {
					if ("db" in source) ensureAutomationEventOutbox(source.db)
					const entries =
						"outbox" in source
							? source.outbox.pending(now, BATCH_SIZE)
							: pendingAutomationEvents(source.db, now, BATCH_SIZE)
					batchWasFull ||= entries.length === BATCH_SIZE
					for (const entry of entries) {
						if (!active) break
						try {
							await deps.evaluate(entry.event)
							if ("outbox" in source) source.outbox.delivered(entry.event.id, validTime(deps.now()))
							else markAutomationEventDelivered(source.db, entry.event.id, validTime(deps.now()))
						} catch (cause) {
							const message = errorMessage(cause).trim().slice(0, 1_000) || "Unknown dispatch failure"
							if ("outbox" in source) source.outbox.failed(entry.event.id, message, validTime(deps.now()))
							else markAutomationEventFailed(source.db, entry.event.id, message, validTime(deps.now()))
							deps.onError(`Automation event ${entry.event.id} failed: ${message}`)
						}
					}
					if ("outbox" in source) source.outbox.prune(Math.max(0, now - deps.retentionMs))
					else pruneAutomationEventOutbox(source.db, Math.max(0, now - deps.retentionMs))
				} catch (cause) {
					deps.onError(`Automation outbox ${source.name} failed: ${errorMessage(cause)}`)
				}
			}
		} finally {
			const immediate = wakeRequested || batchWasFull
			wakeRequested = false
			arm(sources, deps.now(), immediate)
		}
	}

	return {
		async start() {
			if (active) return
			active = true
			unsubscribe = subscribeAutomationEventWake(() => void drain())
			await drain()
		},
		async stop() {
			active = false
			wakeRequested = false
			unsubscribe?.()
			unsubscribe = null
			clearScheduledTimer()
			// The current evaluation owns its side effects and durable acknowledgement.
			// Finish it before Core exits; subsequent entries remain pending for restart.
			await draining
		},
		async wake() {
			await drain()
		},
		async drainNow() {
			await drain()
		},
	}
}

let defaultDispatcher: AutomationEventDispatcher | null = null

export function startAutomationEventDispatcher(): void {
	defaultDispatcher ??= createAutomationEventDispatcher()
	void defaultDispatcher.start()
}

export async function stopAutomationEventDispatcher(): Promise<void> {
	const dispatcher = defaultDispatcher
	await dispatcher?.stop()
	if (defaultDispatcher === dispatcher) defaultDispatcher = null
}

function dispatcherDependencies(
	input: Partial<AutomationEventDispatcherDependencies>,
): AutomationEventDispatcherDependencies {
	return {
		sources: input.sources ?? defaultSources,
		evaluate: input.evaluate ?? ((event) => evaluateAutomationEvent(event)),
		now: input.now ?? (() => Date.now()),
		setTimer: input.setTimer ?? ((callback, delay) => setTimeout(callback, delay)),
		clearTimer: input.clearTimer ?? ((handle) => clearTimeout(handle)),
		pollMs: positiveDuration(input.pollMs ?? DEFAULT_POLL_MS),
		retentionMs: positiveDuration(input.retentionMs ?? DEFAULT_RETENTION_MS),
		onError: input.onError ?? ((message) => console.error(`[automations] ${message}`)),
		reconcileCommands: input.reconcileCommands ?? ((now) => reconcileAutomationPhoneCommandRuns(now)),
	}
}

function defaultSources(): AutomationEventSource[] {
	return [
		{ name: "core", db: getUserStateHandle().db },
		{ name: "todos", outbox: getTodoHandle().outbox },
		{ name: "calendar", outbox: getEventHandle().outbox },
	]
}

function positiveDuration(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > 365 * 24 * 60 * 60_000) {
		throw new Error("automation_dispatcher_duration_invalid")
	}
	return value
}

function validTime(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) throw new Error("automation_dispatcher_time_invalid")
	return value
}
