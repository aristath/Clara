import { join, resolve } from "node:path"
import { appRoot } from "../core/app-root"
import { createGoQuery } from "../core/go-engine"

const query = createGoQuery(
	() => join(appRoot(), ".bin", "todos"),
	() => join(appRoot(), "scripts", "todos-worker.mjs"),
)

export function todoQuery<T>(request: Record<string, unknown>): T {
	return query<T>({ calendarConfig: resolve("data/calendar.json"), now: Date.now(), ...request })
}

export function todoQueryAsync<T>(request: Record<string, unknown>): Promise<T> {
	return query.async<T>({ calendarConfig: resolve("data/calendar.json"), now: Date.now(), ...request })
}
