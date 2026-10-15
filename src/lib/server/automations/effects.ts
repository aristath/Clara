import type { AutomationStore } from "./store"
import { persistAutomation } from "./files"
interface Effect {
	id: string
	runId: string
	kind: string
	state: "running" | "returned"
	value: unknown
	startedAt: number
}
const active = new WeakMap<AutomationStore, Map<string, Promise<unknown>>>()
/** Existing action owners supply stable dedupe identities. Save returned results before advancing. */
export async function automationEffect<T>(
	store: AutomationStore,
	runId: string,
	kind: string,
	action: () => T | Promise<T>,
): Promise<T> {
	const id = JSON.stringify([runId, kind])
	let running = active.get(store)
	if (!running) active.set(store, (running = new Map<string, Promise<unknown>>()))
	const existing = running.get(id)
	if (existing) return existing as Promise<T>
	const promise = (async () => {
		const saved = await persistAutomation(() => store.files.read<Effect>("effects", id))
		if (saved?.state === "returned") return saved.value as T
		if (saved?.state === "running" && kind === "clara-answer")
			throw new Error("automation_clara_answer_outcome_uncertain")
		const startedAt = saved?.startedAt ?? Date.now()
		await persistAutomation(() =>
			store.files.put("effects", id, { id, runId, kind, state: "running", value: null, startedAt }, ["value"]),
		)
		const value = await action()
		await persistAutomation(() =>
			store.files.put("effects", id, { id, runId, kind, state: "returned", value, startedAt }, ["value"]),
		)
		return value
	})()
	running.set(id, promise)
	try {
		return await promise
	} finally {
		running.delete(id)
	}
}
