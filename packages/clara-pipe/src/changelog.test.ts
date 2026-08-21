import { describe, expect, it } from "vitest"
import {
	DEFAULT_BATCH_CAP,
	computeChangelog,
	isLogEntity,
	isStateEntity,
	type ChangelogResult,
	type MemoryStore,
} from "./changelog.ts"
import type { LogCursor, LogDelta, StateDelta } from "./types.ts"

function makeStore(): MemoryStore {
	return {
		log: { messages: new Map(), runs: new Map() },
		state: {},
		tombstones: { messages: [], runs: [] },
	}
}

/** Append a tombstone (append-only; seq = position in the list). */
function tomb(store: MemoryStore, entity: string, id: number): void {
	store.tombstones[entity].push({ seq: store.tombstones[entity].length + 1, id })
}

function msg(id: number, session = "s1"): Record<string, unknown> {
	return {
		id,
		session_id: session,
		role: "user",
		content: `{"version":1,"parts":[{"text":"m${id}"}]}`,
		created_at: 1_700_000_000_000 + id,
	}
}

function runRow(rowid: number, status = "done"): Record<string, unknown> {
	return { rowid, id: `run-${rowid}`, status, created_at: 1_700_000_000_000 + rowid }
}

/** Test narrowing: assert the entity is log-class and hand back the delta. */
function log(res: ChangelogResult, entity: string): LogDelta {
	const d = res.entities[entity]
	if (d?.kind !== "log") throw new Error(`expected log delta for ${entity}`)
	return d
}

/** Test narrowing: assert the entity is state-class and hand back the delta. */
function state(res: ChangelogResult, entity: string): StateDelta {
	const d = res.entities[entity]
	if (d?.kind !== "state") throw new Error(`expected state delta for ${entity}`)
	return d
}

describe("computeChangelog", () => {
	it("baseline: empty cursors return everything, state snapshots included", async () => {
		const store = makeStore()
		store.log.messages.set(1, msg(1))
		store.log.messages.set(2, msg(2))
		store.log.runs.set(7, runRow(7))
		store.state.todos = [{ id: "t1", text: "buy milk", done: false }]

		const res = await computeChangelog(store, {})
		expect(res.truncated).toBe(false)
		expect(log(res, "messages")).toEqual({
			kind: "log",
			added: [msg(1), msg(2)],
			deleted: [],
			cursor: { id: 2, del: 0 },
		})
		expect(log(res, "runs")).toEqual({ kind: "log", added: [runRow(7)], deleted: [], cursor: { id: 7, del: 0 } })
		const todosDelta = state(res, "todos")
		expect(todosDelta.kind).toBe("state")
		expect(todosDelta.version).toMatch(/^[0-9a-f]{64}$/)
		expect(todosDelta.snapshot).toEqual([{ id: "t1", text: "buy milk", done: false }])
		// Entities the store doesn't have still get a delta (empty baseline).
		const sessionsDelta = state(res, "sessions")
		expect(sessionsDelta.kind).toBe("state")
		expect(sessionsDelta.version).toMatch(/^[0-9a-f]{64}$/)
		expect(sessionsDelta.snapshot).toEqual([])
	})

	it("idempotent replay: same cursors produce empty deltas, no cursor movement", async () => {
		const store = makeStore()
		store.log.messages.set(1, msg(1))
		store.log.messages.set(2, msg(2))
		const version = state(await computeChangelog(store, {}), "todos").version

		const res = await computeChangelog(store, {
			messages: { id: 2, del: 0 },
			runs: { id: 0, del: 0 },
			todos: version,
		})
		expect(log(res, "messages")).toEqual({ kind: "log", added: [], deleted: [], cursor: { id: 2, del: 0 } })
		expect(state(res, "todos")).toEqual({ kind: "state", version })
	})

	it("detects appends and deletes between cursors", async () => {
		const store = makeStore()
		store.log.messages.set(1, msg(1))
		store.log.messages.set(2, msg(2))
		store.log.messages.set(3, msg(3))
		const first = await computeChangelog(store, { messages: { id: 0, del: 0 } })
		expect(log(first, "messages").cursor).toEqual({ id: 3, del: 0 })

		// Append 4, 5 and delete 2 (tombstoned — below the id cursor!).
		store.log.messages.set(4, msg(4))
		store.log.messages.set(5, msg(5))
		store.log.messages.delete(2)
		tomb(store, "messages", 2)
		const second = await computeChangelog(store, { messages: log(first, "messages").cursor })
		expect(log(second, "messages")).toEqual({
			kind: "log",
			added: [msg(4), msg(5)],
			deleted: [2],
			cursor: { id: 5, del: 1 },
		})
	})

	it("recovers deletes via tombstones (any id, including the maximum)", async () => {
		const store = makeStore()
		for (const id of [1, 2, 3, 4, 5]) store.log.messages.set(id, msg(id))
		store.log.messages.delete(3) // middle row
		store.log.messages.delete(5) // the maximum
		tomb(store, "messages", 3)
		tomb(store, "messages", 5)
		const res = await computeChangelog(store, { messages: { id: 0, del: 0 } })
		expect(log(res, "messages").deleted).toEqual([3, 5])
		expect(log(res, "messages").added.map((r) => r.id)).toEqual([1, 2, 4])
		expect(log(res, "messages").cursor).toEqual({ id: 4, del: 2 })

		// Reported exactly once: the next sync is empty.
		const again = await computeChangelog(store, { messages: log(res, "messages").cursor })
		expect(log(again, "messages").deleted).toEqual([])
		expect(log(again, "messages").added).toEqual([])
	})

	it("truncation: batch cap splits adds across responses without loss or dupes", async () => {
		const store = makeStore()
		for (let id = 1; id <= 12; id++) store.log.messages.set(id, msg(id))

		// Cap of 5: response 1 → 1..5, response 2 → 6..10, response 3 → 11..12.
		let cursor: LogCursor = { id: 0, del: 0 }
		const seen: number[] = []
		for (let i = 0; i < 3; i++) {
			const res = await computeChangelog(store, { messages: cursor }, 5)
			const delta = log(res, "messages")
			seen.push(...delta.added.map((r) => r.id as number))
			cursor = delta.cursor
			if (i < 2) expect(res.truncated).toBe(true)
		}
		expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
		expect(cursor).toEqual({ id: 12, del: 0 })
	})

	it("truncation at an entity boundary does NOT advance the next entity's cursor", async () => {
		const store = makeStore()
		for (let id = 1; id <= 5; id++) store.log.messages.set(id, msg(id))
		for (let id = 1; id <= 3; id++) store.log.runs.set(id, runRow(id))

		// Cap of 5: messages take the whole budget; runs must wait.
		const res = await computeChangelog(store, { messages: { id: 0, del: 0 }, runs: { id: 0, del: 0 } }, 5)
		expect(res.truncated).toBe(true)
		expect(log(res, "messages").added).toHaveLength(5)
		expect(log(res, "messages").cursor).toEqual({ id: 5, del: 0 })
		expect(log(res, "runs")).toEqual({ kind: "log", added: [], deleted: [], cursor: { id: 0, del: 0 } })

		// Continuation: runs now flow, nothing re-sent for messages.
		const res2 = await computeChangelog(
			store,
			{ messages: log(res, "messages").cursor, runs: { id: 0, del: 0 } },
			5,
		)
		expect(res2.truncated).toBe(false)
		expect(log(res2, "messages").added).toEqual([])
		expect(log(res2, "runs").added.map((r) => r.rowid)).toEqual([1, 2, 3])
		expect(log(res2, "runs").cursor).toEqual({ id: 3, del: 0 })
	})

	it("deletes flow as soon as their tombstone is reported, exactly once", async () => {
		const store = makeStore()
		for (let id = 1; id <= 10; id++) store.log.messages.set(id, msg(id))
		store.log.messages.delete(2)
		store.log.messages.delete(9)
		tomb(store, "messages", 2)
		tomb(store, "messages", 9)

		const res = await computeChangelog(store, { messages: { id: 0, del: 0 } }, 5)
		expect(res.truncated).toBe(true)
		// Tombstones are reported in full (the del cursor makes re-reporting
		// impossible); adds are budgeted: 1,3,4,5,6 (2 missing).
		expect(log(res, "messages").cursor).toEqual({ id: 6, del: 2 })
		expect(log(res, "messages").deleted).toEqual([2, 9])
		expect(log(res, "messages").added.map((r) => r.id)).toEqual([1, 3, 4, 5, 6])

		const res2 = await computeChangelog(store, { messages: log(res, "messages").cursor }, 5)
		expect(res2.truncated).toBe(false)
		expect(log(res2, "messages").deleted).toEqual([])
		expect(log(res2, "messages").added.map((r) => r.id)).toEqual([7, 8, 10])
	})

	it("state class: version changes only when content changes; snapshot omitted when unchanged", async () => {
		const store = makeStore()
		store.state.todos = [{ id: "t1", text: "a" }]
		const v1 = state(await computeChangelog(store, {}), "todos").version

		// Unchanged content → same version.
		const unchanged = await computeChangelog(store, { todos: v1 })
		expect(state(unchanged, "todos").version).toBe(v1)
		expect(state(unchanged, "todos").snapshot).toBeUndefined()

		// Content change → new version + snapshot.
		store.state.todos = [
			{ id: "t1", text: "a" },
			{ id: "t2", text: "b" },
		]
		const changed = await computeChangelog(store, { todos: v1 })
		expect(state(changed, "todos").version).not.toBe(v1)
		expect(state(changed, "todos").snapshot).toHaveLength(2)

		// Key order within a row must not change the version.
		store.state.todos = [
			{ text: "a", id: "t1" },
			{ text: "b", id: "t2" },
		]
		const reordered = await computeChangelog(store, { todos: state(changed, "todos").version })
		expect(state(reordered, "todos").version).toBe(state(changed, "todos").version)
	})
})

describe("entity classification", () => {
	it("log vs state", () => {
		expect(isLogEntity("messages")).toBe(true)
		expect(isLogEntity("runs")).toBe(true)
		expect(isLogEntity("todos")).toBe(false)
		expect(isStateEntity("todos")).toBe(true)
		expect(isStateEntity("settings")).toBe(true)
		expect(isStateEntity("messages")).toBe(false)
	})

	it("default batch cap is 500 (SPEC §6)", () => {
		expect(DEFAULT_BATCH_CAP).toBe(500)
	})
})
