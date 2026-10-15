import { recoverAutomationPhoneCleanups, recoverAutomationDeviceRevocations } from "./phone-cleanup"
import { forAutomationUsers } from "./users"
import { runWithUserContext } from "../core/users"
import type { TodoOutbox } from "../todos/outbox"
import { type AutomationStore } from "./store"
import { persistAutomation, automationDispatchProgress } from "./files"
import { errorMessage } from "@clara/shared"
import { getEventHandle } from "$lib/server/events/store"
import { getTodoHandle } from "$lib/server/todos/store"
import {
	evaluateAutomationEvent,
	resumeIncompleteAutomationRuns,
	type AutomationEvent,
	type AutomationEvaluationResult,
} from "./evaluator"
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
	| { name: string; store: AutomationStore }
	| { name: string; outbox: Pick<TodoOutbox, "pending" | "nextAttemptAt" | "delivered" | "failed" | "prune"> }

export interface AutomationEventDispatcherDependencies {
	sources: () => AutomationEventSource[]
	evaluate: (event: AutomationEvent, source?: AutomationEventSource) => Promise<AutomationEvaluationResult>
	now: () => number
	setTimer: (callback: () => void, delayMs: number) => DispatcherTimer
	clearTimer: (timer: DispatcherTimer) => void
	pollMs: number
	retentionMs: number
	onError: (message: string) => void
	reconcileCommands: (
		now: number,
	) => { expired: number; settled: number } | Promise<{ expired: number; settled: number }>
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

	let active = false,
		scheduling = false,
		wakeRequested = false,
		pruneAt = 0
	let timer: DispatcherTimer | null = null,
		unsubscribe: (() => void) | null = null,
		reconciling: Promise<unknown> | null = null
	const entries = new Map<string, Promise<void>>()
	const sourcesInProgress = new Set<string>()
	const tasks = new Set<Promise<unknown>>()
	function track<T>(promise: Promise<T>): Promise<T> {
		tasks.add(promise)
		void promise
			.finally(() => tasks.delete(promise))
			.catch(() => {
				/* task owns its error */
			})
		return promise
	}
	function clearTimer() {
		if (timer) deps.clearTimer(timer)
		timer = null
	}
	function arm(sources: AutomationEventSource[], now: number, immediate: boolean) {
		if (!active) return
		clearTimer()
		let delay = immediate ? 1 : deps.pollMs
		for (const source of sources)
			try {
				const next =
					"outbox" in source ? source.outbox.nextAttemptAt() : nextAutomationEventAttemptAt(source.store)
				if (next !== null) delay = Math.min(delay, Math.max(entries.size ? 3000 : 1, next - now))
			} catch (error) {
				deps.onError(`Automation outbox ${source.name} could not be scheduled: ${errorMessage(error)}`)
				delay = Math.min(delay, 3000)
			}
		timer = deps.setTimer(() => void drain(), delay)
		timer.unref?.()
	}
	function drain(): Promise<void> {
		if (!active) return Promise.resolve()
		if (scheduling) {
			wakeRequested = true
			return Promise.resolve()
		}
		scheduling = true
		clearTimer()
		const started: Promise<unknown>[] = []
		let sources: AutomationEventSource[] = []
		try {
			sources = deps.sources()
			const now = validTime(deps.now())
			if (!reconciling) {
				reconciling = track(
					Promise.resolve()
						.then(() => deps.reconcileCommands(now))
						.catch((error) => deps.onError(`Automation recovery deferred: ${errorMessage(error)}`))
						.finally(() => {
							reconciling = null
						}),
				)
				started.push(reconciling)
			}

			for (const source of sources) {
				if (sourcesInProgress.has(source.name)) continue
				sourcesInProgress.add(source.name)
				const worker = Promise.resolve().then(async () => {
					try {
						if ("store" in source) ensureAutomationEventOutbox(source.store)
						const pending =
							"outbox" in source
								? source.outbox.pending(now, BATCH_SIZE)
								: pendingAutomationEvents(source.store, now, BATCH_SIZE)
						for (const entry of pending) {
							if (!active) break
							const key = JSON.stringify([source.name, entry.event.id])
							if (entries.has(key)) continue
							const { work, proceed } = automationDispatchProgress(async () => {
								try {
									await deps.evaluate(entry.event, source)
									await persistAutomation(() =>
										"outbox" in source
											? source.outbox.delivered(entry.event.id, validTime(deps.now()))
											: markAutomationEventDelivered(
													source.store,
													entry.event.id,
													validTime(deps.now()),
												),
									)
								} catch (error) {
									const message =
										errorMessage(error).trim().slice(0, 1000) || "Unknown dispatch failure"
									try {
										if ("outbox" in source)
											source.outbox.failed(entry.event.id, message, validTime(deps.now()))
										else
											markAutomationEventFailed(
												source.store,
												entry.event.id,
												message,
												validTime(deps.now()),
											)
									} catch (saveError) {
										deps.onError(`Automation retry save deferred: ${errorMessage(saveError)}`)
									}
									deps.onError(`Automation event ${entry.event.id} failed: ${message}`)
								}
							})
							const task = work.finally(() => entries.delete(key))
							entries.set(key, task)
							void track(task)
							await proceed
						}
						if (now >= pruneAt) {
							if ("outbox" in source) source.outbox.prune(Math.max(0, now - deps.retentionMs))
							else {
								pruneAutomationEventOutbox(source.store, Math.max(0, now - deps.retentionMs))
								source.store.pruneRuns(now)
								for (const effect of source.store.files.metadata("effects"))
									if (
										String(effect.id).startsWith("pipe:") &&
										effect.state === "returned" &&
										Number(effect.createdAt) < now - 86400000
									)
										source.store.files.remove("effects", effect.id)
							}
						}
					} catch (error) {
						deps.onError(`Automation outbox ${source.name} failed: ${errorMessage(error)}`)
					} finally {
						sourcesInProgress.delete(source.name)
					}
				})
				started.push(track(worker))
			}
		} catch (error) {
			deps.onError(`Automation dispatch deferred: ${errorMessage(error)}`)
		} finally {
			scheduling = false
			const immediate = wakeRequested
			wakeRequested = false
			arm(sources, deps.now(), immediate)
		}
		return Promise.allSettled(started).then(() => {
			pruneAt = deps.now() + 3600000
			if (active) arm(sources, deps.now(), false)
		})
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
			unsubscribe?.()
			unsubscribe = null
			clearTimer()
			await Promise.allSettled([...tasks])
		},
		wake: drain,
		drainNow: drain,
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
		evaluate:
			input.evaluate ??
			(async (event, source) => {
				if (source && "store" in source)
					return runWithUserContext(source.store.userId, () =>
						evaluateAutomationEvent(event, { store: source.store }),
					)
				const results = forAutomationUsers((store) => evaluateAutomationEvent(event, { store }))
				const all = await Promise.all(results)
				return {
					eventId: event.id,
					matchedRuleIds: all.flatMap((row) => row.matchedRuleIds),
					runs: all.flatMap((row) => row.runs),
				}
			}),
		now: input.now ?? (() => Date.now()),
		setTimer: input.setTimer ?? ((callback, delay) => setTimeout(callback, delay)),
		clearTimer: input.clearTimer ?? ((handle) => clearTimeout(handle)),
		pollMs: positiveDuration(input.pollMs ?? DEFAULT_POLL_MS),
		retentionMs: positiveDuration(input.retentionMs ?? DEFAULT_RETENTION_MS),
		onError: input.onError ?? ((message) => console.error(`[automations] ${message}`)),
		reconcileCommands:
			input.reconcileCommands ??
			(async (now) => {
				const all = await Promise.all(
					forAutomationUsers(async (store) => {
						recoverAutomationPhoneCleanups(store)
						recoverAutomationDeviceRevocations(store)
						await resumeIncompleteAutomationRuns(store)
						if (!store.files.metadata("runs", true).some((row) => row.status === "pending_execution"))
							return { expired: 0, settled: 0 }
						return reconcileAutomationPhoneCommandRuns(now, store)
					}),
				)
				return {
					expired: all.reduce((sum, row) => sum + row.expired, 0),
					settled: all.reduce((sum, row) => sum + row.settled, 0),
				}
			}),
	}
}

function defaultSources(): AutomationEventSource[] {
	return [
		...forAutomationUsers((store) => ({ name: `core:${store.userId}`, store })),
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
