import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import { appRoot } from "./app-root"
import { createGoQuery } from "./go-engine"

const query = createGoQuery(
	() => join(appRoot(), ".bin", "agenda"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
export function agendaQuery<T>(request: Record<string, unknown>): T {
	return query<T>({ calendarConfig: resolve("data/calendar.json"), ...request })
}
export function agendaQueryAsync<T>(request: Record<string, unknown>): Promise<T> {
	return query.async<T>({ calendarConfig: resolve("data/calendar.json"), ...request })
}
export function agendaCalendarQuery<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted()
	const requestId = randomUUID()
	return new Promise<T>((resolveResult, reject) => {
		let settled = false
		const finish = (error?: Error, value?: T) => {
			if (settled) return
			settled = true
			signal?.removeEventListener("abort", abort)
			if (error) reject(error)
			else resolveResult(value!)
		}
		const abort = () => {
			void agendaQueryAsync({ domain: "calendar", op: "cancel", requestId }).catch(() => undefined)
			finish(new Error("Calendar operation cancelled"))
		}
		signal?.addEventListener("abort", abort, { once: true })
		void agendaQueryAsync<T>({ ...request, domain: "calendar", requestId }).then(
			(value) => finish(undefined, value),
			(error: Error) => finish(error),
		)
		if (signal?.aborted) abort()
	})
}
