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
