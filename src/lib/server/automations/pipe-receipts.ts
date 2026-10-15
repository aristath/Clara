import type { AutomationStore } from "./store"
import { persistAutomation, AutomationStorageError } from "./files"
export interface AutomationReceipt<T = unknown> {
	id: string
	state: "prepared" | "returned"
	result: T | null
	createdAt: number
}
const inFlight = new WeakMap<AutomationStore, Map<string, Promise<unknown>>>()
export function readAutomationReceipt<T>(store: AutomationStore, key: string) {
	return store.files.read<AutomationReceipt<T>>("effects", `pipe:${key}`)
}
/** A file transaction commits pure automation changes with their replayable phone acknowledgement. */
export async function automationPipeWrite<T>(
	store: AutomationStore,
	key: string,
	synchronous: boolean,
	apply: (replay: boolean) => T | Promise<T>,
	before: () => void,
	after: (result: T) => void,
	onError: (error: unknown) => T,
): Promise<T> {
	let pending = inFlight.get(store)
	if (!pending) inFlight.set(store, (pending = new Map<string, Promise<unknown>>()))
	const existing = pending.get(key)
	if (existing) return existing as Promise<T>
	const promise = (async () => {
		const id = `pipe:${key}`,
			saved = await persistAutomation(() => readAutomationReceipt<T>(store, key))
		if (saved?.state === "returned") {
			after(saved.result as T)
			return saved.result as T
		}
		const createdAt = saved?.createdAt ?? Date.now()
		if (!saved)
			await persistAutomation(() =>
				store.files.put("effects", id, { id, state: "prepared", result: null, createdAt }, ["result"]),
			)
		before()
		const publish = (result: T) => {
			store.files.put("effects", id, { id, state: "returned", result, createdAt }, ["result"])
			return result
		}
		let result: T
		if (synchronous) {
			try {
				result = await persistAutomation(() =>
					store.atomic(() => {
						const value = apply(Boolean(saved))
						if (value instanceof Promise) throw new Error("Expected synchronous automation file operation")
						return publish(value)
					}),
				)
			} catch (error) {
				if (isAutomationStorageFailure(error)) throw error
				result = onError(error)
				await persistAutomation(() => publish(result))
			}
		} else {
			result = await apply(Boolean(saved))
			await persistAutomation(() => publish(result))
		}
		after(result)
		return result
	})()
	pending.set(key, promise)
	try {
		return await promise
	} finally {
		pending.delete(key)
	}
}
export const isAutomationStorageFailure = (error: unknown) => error instanceof AutomationStorageError
