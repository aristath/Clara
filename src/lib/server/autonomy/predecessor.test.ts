import runtime from "../core/runtime-config"
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { tmpdir } from "node:os"
import { expect, it, vi } from "vitest"
import { AutonomyScheduleStore, restMinutes } from "./schedule"
import { AutonomyScheduler, type ScheduledScope } from "./scheduler"
import { autonomySessionId, currentAutonomySessionId, ensureAutonomySession } from "./sessions"
import { validTopicName, topicKey, readTopic, writeTopic, listTopics, deleteTopic } from "./topics"
import { FileChatStore } from "../chat/file-store"
import { fixtureSession, fixtureSessionChange, fixtureMessage } from "../chat/file-test-support"

const LONG_AUTONOMY_REST_MS = 5 * 60 * 60 * 1000
const TOPIC_AUTONOMY_MAX_AGE_MS = runtime.autonomy.topicArchiveDays * 24 * 60 * 60 * 1000

function files(root: string) {
	const output: Record<string, { text: string; mode: number }> = {}
	function walk(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) walk(path)
			else if (entry.isFile())
				output[relative(root, path)] = { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 }
		}
	}
	walk(root)
	return output
}
async function scenario(
	name: string,
	execute: (root: string, record: (operation: () => unknown) => unknown) => void | Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), "clara-autonomy-predecessor-")),
		results: unknown[] = []
	const record = (operation: () => unknown) => {
		try {
			const value = operation()
			results.push({ value: value ?? null })
			return value
		} catch (cause) {
			const error = cause as Error & { code?: string }
			results.push(error.code ? { code: error.code } : { error: error.message })
			return undefined
		}
	}
	try {
		await execute(root, record)
		const uuids = new Map<string, string>()
		const text = JSON.stringify({ name, results, files: files(root) })
			.split(root)
			.join("/fixture")
			.replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, (value) => {
				if (!uuids.has(value)) uuids.set(value, `uuid${uuids.size + 1}`)
				return uuids.get(value)!
			})
		return JSON.parse(text) as unknown
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}
it("matches the captured TypeScript autonomy predecessor", async () => {
	const cases: unknown[] = []
	cases.push(
		await scenario("rest normalization", (_root, record) => {
			for (const value of [
				undefined,
				null,
				"",
				"  ",
				"nonsense",
				Infinity,
				NaN,
				"30",
				"+3e1",
				"0x10",
				true,
				false,
				{},
				[],
				0,
				480,
				-3,
				900,
				0.5,
				" .5 ",
				"1e309",
			])
				record(() => restMinutes(value))
		}),
	)
	for (const topic of [undefined, "κήπος.md"])
		cases.push(
			await scenario(`durable rest ${topic ?? "generic"}`, (root, record) => {
				const directory = (user: string) => join(root, user),
					scope = { kind: "generic" as const, userId: "clara", ...(topic === undefined ? {} : { topic }) }
				let store = new AutonomyScheduleStore(directory)
				record(() => store.read(scope))
				record(() => store.ensure(scope, 300000, 1000))
				record(() => store.begin(scope, "cycle", 2000))
				record(() => store.request(scope, "cycle", "first", 480))
				record(() => store.request(scope, "cycle", "last", "30"))
				record(() => store.request(scope, "cycle", "first", 0))
				store = new AutonomyScheduleStore(directory)
				record(() => store.read(scope))
				record(() => store.request(scope, "wrong", "bad", 1))
				record(() => store.complete(scope, 300000, 120000))
				record(() => store.ensure(scope, 7200000, 130000))
				record(() => store.defer(scope, 10000, 140000))
				record(() => store.read(scope))
				record(() => store.begin(scope, "next", 150000))
				record(() => store.begin(scope, "third", 150001))
				record(() => store.complete(scope, 300000, 150100))
				record(() => store.complete(scope, 300000, 150200))
				const other = { kind: "user" as const, userId: "user-1" }
				record(() => store.ensure(other, 90000, 1000))
				record(() => store.read(other))
			}),
		)
	cases.push(
		await scenario("damaged schedule retained", (root, record) => {
			const store = new AutonomyScheduleStore((user) => join(root, user)),
				scope = { kind: "generic" as const, userId: "clara" }
			record(() => store.ensure(scope, 10000, 1000))
			writeFileSync(join(root, "clara/autonomy/generic.json"), '{"broken":true}')
			record(() => store.ensure(scope, 10000, 2000))
		}),
	)
	cases.push(
		await scenario("topic files and identifiers", (root, record) => {
			const directory = join(root, "topics")
			for (const value of [
				null,
				1,
				"garden.md",
				"κήπος.md",
				"🌿.md",
				" .md",
				".hidden.md",
				"../a.md",
				"a/b.md",
				"a\\b.md",
				"line\n.md",
				"a.MD",
				"",
			]) {
				record(() => validTopicName(value))
				if (typeof value === "string") record(() => topicKey(value))
			}
			record(() => listTopics(directory))
			record(() => readTopic("garden.md", directory))
			for (const name of ["garden.md", "κήπος.md", "🌿.md", "\uE000.md"])
				record(() => writeTopic(name, `# ${name}\nQuestions 🌿\n`, true, directory))
			record(() => listTopics(directory))
			record(() => writeTopic("garden.md", "collision", true, directory))
			record(() => writeTopic("missing.md", "", false, directory))
			record(() => writeTopic("garden.md", "", false, directory))
			record(() => readTopic("garden.md", directory))
			record(() => deleteTopic("garden.md", directory))
			record(() => deleteTopic("garden.md", directory))
			record(() => listTopics(directory))
		}),
	)
	cases.push(
		await scenario("session reuse and long-rest archive", (root, record) => {
			const handle = new FileChatStore(join(root, "chats"), "user-1", false)
			const first = record(() => ensureAutonomySession("generic", "user-1", 100000, handle)) as string
			fixtureMessage(handle, first, "assistant", "A retained exploration 🌿", 150000)
			for (const rest of [0, LONG_AUTONOMY_REST_MS - 1, LONG_AUTONOMY_REST_MS])
				record(() => ensureAutonomySession("generic", "clara", 200000 + rest, handle, 200000))
			record(() => currentAutonomySessionId("generic", "clara", handle))
			record(() => ensureAutonomySession("generic", "clara", 200000 + LONG_AUTONOMY_REST_MS + 1, handle, 200000))
			record(() => ensureAutonomySession("generic", "clara", 200000 + LONG_AUTONOMY_REST_MS + 2, handle, 200000))
			record(() => handle.session(first))
			record(() => handle.messages(first))
			record(() => ensureAutonomySession("user", " USER-2! ", 100000, handle))
			record(() => autonomySessionId("user", " USER-2! "))
		}),
	)
	cases.push(
		await scenario("topic age archive boundaries", (root, record) => {
			const handle = new FileChatStore(join(root, "chats"), "clara", false),
				created = Date.UTC(2026, 9, 30, 12)
			const first = record(() =>
				ensureAutonomySession("generic", "clara", created, handle, undefined, "garden.md"),
			) as string
			fixtureMessage(handle, first, "assistant", "The original topic history", created + 1000)
			record(() =>
				ensureAutonomySession(
					"generic",
					"clara",
					created + TOPIC_AUTONOMY_MAX_AGE_MS - 1,
					handle,
					created,
					"garden.md",
				),
			)
			record(() =>
				ensureAutonomySession(
					"generic",
					"clara",
					created + TOPIC_AUTONOMY_MAX_AGE_MS,
					handle,
					created,
					"garden.md",
				),
			)
			record(() => currentAutonomySessionId("generic", "clara", handle, "garden.md"))
			record(() => handle.session(first))
			record(() => handle.messages(first))
			record(() => ensureAutonomySession("user", "user-1", created, handle, undefined, "garden.md"))
		}),
	)
	for (const metadata of [
		{},
		{ system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "user-1" } },
		{ system: { kind: "autonomy", autonomyKind: "user", ownerUserId: "clara" } },
	])
		cases.push(
			await scenario(`reserved id ${JSON.stringify(metadata)}`, (root, record) => {
				const handle = new FileChatStore(join(root, "chats"), "clara", false)
				fixtureSession(handle, "system_autonomy_generic", "Reserved user data", 100000)
				fixtureSessionChange(handle, "system_autonomy_generic", { meta: metadata })
				record(() => ensureAutonomySession("generic", "clara", 200000, handle))
			}),
		)
	cases.push(
		await scenario("scheduler fairness busy and recovery", async (root, record) => {
			vi.useFakeTimers()
			vi.setSystemTime(100000)
			const store = new AutonomyScheduleStore((user) => join(root, user)),
				generic: ScheduledScope = { kind: "generic", userId: "clara", intervalMs: 1000 },
				garden = { ...generic, topic: "garden.md" },
				user: ScheduledScope = { kind: "user", userId: "user-1", intervalMs: 2000 }
			store.begin(generic, "recover", 90000)
			store.request(generic, "recover", "rest", 0)
			let recovered = false,
				busy = true
			const calls: unknown[] = []
			const scheduler = new AutonomyScheduler({
				store,
				scopes: () => Promise.resolve([generic, garden, user]),
				busy: (scope) => busy && scope.userId === "user-1",
				completed: (_scope, cycle) => (cycle.runId === "recover" && !recovered ? null : Date.now()),
				run: (scope) => {
					calls.push({ scope, at: Date.now() })
					const runId = `run-${calls.length}`
					store.begin(scope, runId, Date.now())
					store.request(scope, runId, "rest", 0)
					return Promise.resolve({ ran: true })
				},
			})
			try {
				scheduler.start()
				await vi.advanceTimersByTimeAsync(5)
				record(() => structuredClone(calls))
				await vi.advanceTimersByTimeAsync(1000)
				record(() => structuredClone(calls))
				recovered = true
				busy = false
				await vi.advanceTimersByTimeAsync(1000)
				record(() => structuredClone(calls))
				await scheduler.stop()
				record(() => [store.read(generic), store.read(garden), store.read(user)])
			} finally {
				await scheduler.stop()
				vi.useRealTimers()
			}
		}),
	)
	expect(cases).toEqual(
		(
			JSON.parse(readFileSync("packages/conversations/testdata/autonomy-predecessor.json", "utf8")) as {
				cases: unknown[]
			}
		).cases,
	)
	expect(cases).toHaveLength(11)
})
