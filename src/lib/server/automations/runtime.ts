import { automationQueryAsync } from "./engine"
import { executeAutomation } from "./execution"
import { resolveDependencies } from "./evaluator"
import { getTodoHandle } from "../todos/store"
import { getEventHandle } from "../events/store"
import { subscribeAutomationScheduleRefresh } from "./reschedule-signal"
import { subscribeAutomationEventWake } from "./event-outbox"
import { GoTransportError } from "../core/go-engine"

let running: Promise<void> | null = null
let subscriptions: (() => void)[] = []
let stopping: AbortController | null = null

export function startAutomationRuntime(): void {
	if (running) return
	const calendar = getEventHandle()
	stopping = new AbortController()
	const wake = (schedule = false) => {
		void automationQueryAsync({ op: "executionWake", schedule }).catch((error) =>
			console.warn("Automation wake deferred", error),
		)
	}
	subscriptions = [subscribeAutomationScheduleRefresh(() => wake(true)), subscribeAutomationEventWake(() => wake())]
	running = executeAutomation(
		"executionRuntime",
		{
			todosDirectory: getTodoHandle().root,
			eventsDirectory: calendar.files.root,
			eventHandle: calendar.files.handle,
		},
		resolveDependencies({}),
		undefined,
		stopping.signal,
	)
	void running.catch((error) => console.error("Automation runtime deferred", error))
}

export async function stopAutomationRuntime(): Promise<void> {
	for (const unsubscribe of subscriptions) unsubscribe()
	subscriptions = []
	if (!running) return
	stopping?.abort()
	await automationQueryAsync({ op: "executionRuntimeStop" }).catch((error) => {
		if (!(error instanceof GoTransportError)) throw error
	})
	await running
	running = null
	stopping = null
}
