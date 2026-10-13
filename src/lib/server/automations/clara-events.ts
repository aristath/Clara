import type { Database as DatabaseType } from "better-sqlite3"
import { getUserStateHandle } from "$lib/server/core/user-db"
import { subscribeActivity, type ActivityEnvelope, type ActivityListener } from "$lib/server/observability/activity"
import { enqueueAutomationEvent, ensureAutomationEventOutbox } from "./event-outbox"
import { getAutomationStore, type AutomationStore } from "./store"

export interface ClaraAutomationEventBridgeDependencies {
	db: DatabaseType
	store: AutomationStore
	subscribe: (listener: ActivityListener) => () => void
	onError: (message: string) => void
}

export interface ClaraAutomationEventBridge {
	start(): void
	stop(): void
}

/** Persist selected Clara activity before the transient activity buffer can
 * evict it. Activity is only selected when an enabled rule names its type. */
export function createClaraAutomationEventBridge(
	input: Partial<ClaraAutomationEventBridgeDependencies> = {},
): ClaraAutomationEventBridge {
	const deps = dependencies(input)
	let unsubscribe: (() => void) | null = null

	function receive(envelope: ActivityEnvelope): void {
		try {
			if (!hasConsumer(deps.store, envelope.type)) return
			const occurredAt = Date.parse(envelope.ts)
			if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) throw new Error("clara_activity_time_invalid")
			enqueueAutomationEvent(
				deps.db,
				{
					id: `clara:${envelope.ts}:${envelope.seq}`,
					kind: "clara",
					occurredAt,
					payload: {
						...envelope.event,
						eventType: envelope.type,
						activitySeq: envelope.seq,
					},
				},
				occurredAt,
			)
		} catch (cause) {
			deps.onError(`Clara activity ${envelope.type} could not be queued for automation: ${errorText(cause)}`)
		}
	}

	return {
		start() {
			if (unsubscribe) return
			ensureAutomationEventOutbox(deps.db)
			unsubscribe = deps.subscribe(receive)
		},
		stop() {
			unsubscribe?.()
			unsubscribe = null
		},
	}
}

let defaultBridge: ClaraAutomationEventBridge | null = null

export function startClaraAutomationEventBridge(): void {
	defaultBridge ??= createClaraAutomationEventBridge()
	defaultBridge.start()
}

export function stopClaraAutomationEventBridge(): void {
	defaultBridge?.stop()
	defaultBridge = null
}

function dependencies(input: Partial<ClaraAutomationEventBridgeDependencies>): ClaraAutomationEventBridgeDependencies {
	return {
		db: input.db ?? getUserStateHandle().db,
		store: input.store ?? getAutomationStore(),
		subscribe: input.subscribe ?? subscribeActivity,
		onError: input.onError ?? ((message) => console.error(`[automations] ${message}`)),
	}
}

function hasConsumer(store: AutomationStore, eventType: string): boolean {
	const normalizedType = eventType.toLocaleLowerCase()
	return store.listRules({ archived: false }).some((rule) => {
		if (!rule.enabled || rule.trigger.kind !== "clara") return false
		const eventTypes = rule.trigger.eventTypes
		return (
			Array.isArray(eventTypes) &&
			eventTypes.some(
				(candidate) => typeof candidate === "string" && candidate.toLocaleLowerCase() === normalizedType,
			)
		)
	})
}

function errorText(cause: unknown): string {
	return (cause instanceof Error ? cause.message : String(cause)).trim().slice(0, 1_000) || "Unknown error"
}
