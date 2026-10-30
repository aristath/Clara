import "@testing-library/jest-dom/vitest"

// Node 26's native webstorage leaves window.localStorage undefined in jsdom tests
// unless the process was started with --localstorage-file. Give the jsdom window a
// minimal in-memory stand-in so tests that clear/read localStorage keep working.

if (typeof window !== "undefined" && window.localStorage === undefined) {
	const store = new Map<string, string>()
	const memoryStorage: Storage = {
		get length() {
			return store.size
		},
		clear: () => {
			store.clear()
		},
		getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
		key: (index: number) => [...store.keys()][index] ?? null,
		removeItem: (key: string) => {
			store.delete(key)
		},
		setItem: (key: string, value: string) => {
			store.set(key, String(value))
		},
	}
	Object.defineProperty(window, "localStorage", { value: memoryStorage, configurable: true })
}

// Core tests must never read or mutate a developer's installed Clara data.
import { vi, afterAll } from "vitest"
const testData = vi.hoisted(() => ({ directory: "" }))
vi.mock("node:os", async () => {
	const { mkdtempSync } = await import("node:fs")
	const actual = await vi.importActual<typeof import("node:os")>("node:os")
	const { join } = await import("node:path")
	const directory = mkdtempSync(join(actual.tmpdir(), "clara-unit-home-"))
	testData.directory = directory
	return { ...actual, homedir: () => directory }
})

// Only tests with a mocked clock send a fixed timestamp to the native store.
// Production must sample Go's live clock after normalization and queue delays.
vi.mock("$lib/server/core/agenda-engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./src/lib/server/core/agenda-engine")>()
	const withClock = (request: Record<string, unknown>) =>
		vi.isFakeTimers() || vi.isMockFunction(Date.now) ? { now: Date.now(), ...request } : request
	return {
		...actual,
		agendaQuery: <T>(request: Record<string, unknown>) => actual.agendaQuery<T>(withClock(request)),
		agendaQueryAsync: <T>(request: Record<string, unknown>) => actual.agendaQueryAsync<T>(withClock(request)),
		agendaCalendarQuery: <T>(request: Record<string, unknown>, signal?: AbortSignal) =>
			actual.agendaCalendarQuery<T>(withClock(request), signal),
	}
})

afterAll(async () => {
	if (testData.directory) {
		const { rmSync } = await import("node:fs")
		rmSync(testData.directory, { recursive: true, force: true })
	}
})
