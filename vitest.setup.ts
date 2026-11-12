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

// Native callers share one disposable Go owner for each application root. Transport replacement must
// not replace that owner or reopen developer data. Production has no test fallback.
const coreFixture = vi.hoisted(() => ({
	socketPath: "",
	owner: undefined as
		undefined | Promise<Awaited<ReturnType<typeof import("./src/server/test-core-owner").startCoreTestOwner>>>,
}))
vi.mock("$lib/server/core/go-engine", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./src/lib/server/core/go-engine")>()
	const { startCoreTestOwner } = await import("./src/server/test-core-owner")
	const processes = await vi.importActual<typeof import("node:child_process")>("node:child_process")
	const { dirname, resolve } = await import("node:path")
	coreFixture.owner ??= startCoreTestOwner(processes.spawn.bind(processes))
	const owner = await coreFixture.owner
	coreFixture.socketPath = owner.socketPath
	return {
		...actual,
		createGoQuery: (executable: () => string, script: () => string) => {
			const address = script().endsWith("/core-owner-client.mjs")
				? (JSON.parse(executable()) as { socketPath: string; path: string })
				: undefined
			const nativeRequest = address?.path === "/_clara/effects"
			const coreRequest = address?.path === "/_clara/auth" || address?.path === "/_clara/domains" || nativeRequest
			const query = actual.createGoQuery(
				() =>
					coreRequest
						? JSON.stringify({
								socketPath: nativeRequest ? owner.nativeSocketPath : coreFixture.socketPath,
								path: address.path,
							})
						: executable(),
				() => (coreRequest ? resolve("scripts/core-owner-client.mjs") : script()),
			)
			if (address?.path === "/_clara/domains") {
				const fixtureAppRoot = owner.rememberRoot(dirname(address.socketPath), dirname(dirname(script())))
				query({
					op: "_test_open_root",
					_testRoot: dirname(address.socketPath),
					appRoot: fixtureAppRoot,
				})
			}
			const prepare = (request: Record<string, unknown>) => {
				if (request.domain === "live-runs" && (vi.isFakeTimers() || vi.isMockFunction(Date.now)))
					request = { ...request, request: { ...(request.request as object), now: Date.now() } }
				if (
					(vi.isFakeTimers() || vi.isMockFunction(Date.now)) &&
					request.domain === "execution-host" &&
					["invoke", "enqueue", "dispatch"].includes(String(request.command))
				)
					request = { ...request, toolContext: { ...(request.toolContext as object), now: Date.now() } }
				if (request.domain === "chat-context" && request.settings) {
					const settings = request.settings as Record<string, unknown>
					if (settings.songyaBaseUrl === undefined)
						request = { ...request, settings: { ...settings, songyaBaseUrl: "http://127.0.0.1:1" } }
				}
				if (address?.path === "/_clara/domains" || nativeRequest)
					return { ...request, _testRoot: dirname(address.socketPath) }

				return request
			}
			let contextEffects: Promise<void> | undefined
			return Object.assign(<T>(request: Record<string, unknown>) => query<T>(prepare(request)), {
				async: async <T>(request: Record<string, unknown>, signal?: AbortSignal) => {
					if (
						address &&
						(request.domain === "execution-host" ||
							(request.domain === "_test-http" &&
								(String(request.path).startsWith("/api/memory/") ||
									String(request.path).endsWith("/context"))) ||
							request.domain === "chat-background" ||
							request.domain === "chat-execution" ||
							request.domain === "playbook-execution" ||
							request.domain === "playbook-application" ||
							request.domain === "playbook-queue" ||
							request.domain === "chat-queue" ||
							request.domain === "live-runs" ||
							request.domain === "automation-tool" ||
							(request.domain === "tool" &&
								[
									"media_list",
									"media_get",
									"get_available_assets_tags",
									"view_video",
									"automation_add",
									"automation_change",
									"automation_archive",
									"automation_query",
									"automation_history",
								].includes(String(request.op))) ||
							(request.domain === "chat-context" &&
								(request.op === "system-context" ||
									(request.op === "message-project" && !request.planning))) ||
							(request.domain === "media" &&
								(request.request as { op?: string } | undefined)?.op === "asset-data-url"))
					) {
						const { registerExecutionHost } = await import("./src/lib/server/core/domain-client")
						registerExecutionHost()
						await (contextEffects ??= owner.enableEffects(dirname(address.socketPath)))
					}
					return query.async<T>(prepare(request), signal)
				},
			})
		},
	}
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
		calculationQuery: <T>(
			domain: Parameters<typeof actual.calculationQuery>[0],
			request: Record<string, unknown>,
			signal?: AbortSignal,
		) => actual.calculationQuery<T>(domain, withClock(request), signal),
		agendaCalendarQuery: <T>(request: Record<string, unknown>, signal?: AbortSignal) =>
			actual.agendaCalendarQuery<T>(withClock(request), signal),
	}
})

afterAll(async () => {
	await (await coreFixture.owner)?.close()
	if (testData.directory) {
		const { rmSync } = await import("node:fs")
		rmSync(testData.directory, { recursive: true, force: true })
	}
})
