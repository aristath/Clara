import type { AutomationStore } from "./store"
import { persistAutomation } from "./files"
const active = new WeakMap<AutomationStore, Map<string, Promise<unknown>>>()
/** Run the application callback once; Go retains its intent and returned result. */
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
		const receipt = await persistAutomation(() =>
			store.atomic(() =>
				store.files.query<{ returned: boolean; value: T; startedAt: number }>("effectBegin", {
					runId,
					kind,
					now: Date.now(),
				}),
			),
		)
		if (receipt.returned) return receipt.value
		const value = await action()
		await persistAutomation(() =>
			store.atomic(() => store.files.query("effectReturn", { runId, kind, value, startedAt: receipt.startedAt })),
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
