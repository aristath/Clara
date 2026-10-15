import { forAutomationUsers } from "./users"
import { persistAutomation } from "./files"
import {
	subscribeActivity,
	activityVisibleToUser,
	type ActivityEnvelope,
	type ActivityListener,
} from "$lib/server/observability/activity"
import { enqueueAutomationEvent, ensureAutomationEventOutbox } from "./event-outbox"
import { getAutomationStore, type AutomationStore } from "./store"

export interface ClaraAutomationEventBridgeDependencies {
	store: AutomationStore
	subscribe: (listener: ActivityListener) => () => void
	onError: (message: string) => void
}

export interface ClaraAutomationEventBridge {
	start(): void
	stop(): Promise<void>
}

/** Persist selected Clara activity before the transient activity buffer can
 * evict it. Activity is only selected when an enabled rule names its type. */
export function createClaraAutomationEventBridge(
	input: Partial<ClaraAutomationEventBridgeDependencies> = {},
): ClaraAutomationEventBridge {
	const deps = dependencies(input)
	let unsubscribe: (() => void) | null = null
	const pending = new Set<Promise<unknown>>()

	function receive(envelope: ActivityEnvelope): void {
		try {
			if (!activityVisibleToUser(envelope, deps.store.userId)) return
			const occurredAt = Date.parse(envelope.ts)
			if (!Number.isSafeInteger(occurredAt) || occurredAt < 0) throw new Error("clara_activity_time_invalid")
			const saving = persistAutomation(() => {
				if (!hasConsumer(deps.store, envelope.type)) return
				return enqueueAutomationEvent(
					deps.store,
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
			}).catch((cause) => deps.onError(errorText(cause)))
			pending.add(saving)
			void saving.finally(() => pending.delete(saving))
		} catch (cause) {
			deps.onError(`Clara activity ${envelope.type} could not be queued for automation: ${errorText(cause)}`)
		}
	}

	return {
		start() {
			if (unsubscribe) return
			ensureAutomationEventOutbox(deps.store)
			unsubscribe = deps.subscribe(receive)
		},
		async stop() {
			unsubscribe?.()
			unsubscribe = null
			await Promise.allSettled([...pending])
		},
	}
}

const bridges = new Map<string, ClaraAutomationEventBridge>()
let refreshTimer: ReturnType<typeof setInterval> | null = null
function refreshBridges() {
	forAutomationUsers((store) => {
		let bridge = bridges.get(store.userId)
		if (!bridge) {
			bridge = createClaraAutomationEventBridge({ store })
			bridge.start()
			bridges.set(store.userId, bridge)
		}
		return bridge
	})
}
export function startClaraAutomationEventBridge(): void {
	if (refreshTimer) return
	refreshBridges()
	refreshTimer = setInterval(refreshBridges, 30_000)
	refreshTimer.unref()
}
export async function stopClaraAutomationEventBridge(): Promise<void> {
	if (refreshTimer) clearInterval(refreshTimer)
	refreshTimer = null
	await Promise.all([...bridges.values()].map((bridge) => bridge.stop()))
	bridges.clear()
}

function dependencies(input: Partial<ClaraAutomationEventBridgeDependencies>): ClaraAutomationEventBridgeDependencies {
	return {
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
