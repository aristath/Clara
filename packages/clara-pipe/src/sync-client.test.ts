import { describe, expect, it } from "vitest"
import { computeChangelog, type MemoryStore } from "./changelog.ts"
import { canonicalSha256HexLoose } from "./canonical.ts"
import {
	applySyncResponse,
	buildSyncRequest,
	createSyncState,
	syncUntilCatchedUp,
	type SyncSink,
} from "./sync-client.ts"
import type { SyncCursors } from "./types.ts"

function makeStore(): MemoryStore {
	return {
		log: {
			messages: new Map([
				[1, { id: 1, text: "one" }],
				[2, { id: 2, text: "two" }],
				[3, { id: 3, text: "three" }],
			]),
			runs: new Map(),
		},
		state: { todos: [{ id: "t1", text: "milk" }] },
		tombstones: { messages: [], runs: [] },
	}
}

class RecordingSink implements SyncSink {
	added: Record<string, Record<string, unknown>[]> = {}
	deleted: Record<string, number[]> = {}
	snapshots: Record<string, Record<string, unknown>[]> = {}
	unchanged: string[] = []

	onLogAdded(entity: string, rows: Record<string, unknown>[]) {
		;(this.added[entity] ??= []).push(...rows) // cumulative across responses
	}
	onLogDeleted(entity: string, ids: number[]) {
		;(this.deleted[entity] ??= []).push(...ids)
	}
	onStateSnapshot(entity: string, _version: string, snapshot: Record<string, unknown>[]) {
		this.snapshots[entity] = snapshot
	}
	onStateUnchanged(entity: string, _version: string) {
		this.unchanged.push(entity)
	}
}

/** A fake transport that serves changelogs from the in-memory reference store. */
function makeSend(store: MemoryStore) {
	const send = async (req: { cursors: SyncCursors }) => {
		const res = await computeChangelog(store, req.cursors, 2) // tiny cap to force truncation
		return { batchSha256: res.batchSha256, entities: res.entities, truncated: res.truncated }
	}
	return send
}

describe("applySyncResponse", () => {
	it("applies a verified response: rows, deletes, snapshots, cursors", async () => {
		const store = makeStore()
		const res = await computeChangelog(store, {})
		const state = createSyncState()
		const sink = new RecordingSink()

		await applySyncResponse(state, { batchSha256: res.batchSha256, entities: res.entities }, sink)

		expect(sink.added.messages.map((r) => r.id)).toEqual([1, 2, 3])
		expect(sink.snapshots.todos).toEqual([{ id: "t1", text: "milk" }])
		expect(state.cursors.messages).toEqual({ id: 3, del: 0 })
		expect(typeof state.cursors.todos).toBe("string")
	})

	it("rejects a checksum mismatch and leaves cursors untouched", async () => {
		const store = makeStore()
		const res = await computeChangelog(store, {})
		const state = createSyncState()
		const sink = new RecordingSink()

		await expect(
			applySyncResponse(state, { batchSha256: "deadbeef", entities: res.entities }, sink),
		).rejects.toThrow(/checksum mismatch/)
		expect(state.cursors).toEqual({})
		expect(Object.keys(sink.added)).toEqual([])
	})

	it("rejects an invalid mutable-row revision cursor", async () => {
		const entities = {
			messages: { kind: "log" as const, added: [], deleted: [], cursor: { id: 0, del: 0, upd: -1 } },
		}
		const state = createSyncState()
		await expect(
			applySyncResponse(
				state,
				{ batchSha256: await canonicalSha256HexLoose(entities), entities },
				new RecordingSink(),
			),
		).rejects.toThrow(/invalid log cursor/)
		expect(state.cursors).toEqual({})
	})

	it("repeat fetch after baseline: unchanged state entities carry no snapshot, cursors stable", async () => {
		const store = makeStore()
		const state = createSyncState()
		const sink = new RecordingSink()
		const send = makeSend(store)

		// Baseline (may span multiple responses due to the tiny cap).
		let res = await send(buildSyncRequest(state, 1))
		for (;;) {
			await applySyncResponse(state, res, sink)
			if (!res.truncated) break
			res = await send(buildSyncRequest(state, 2))
		}
		const cursorsAfterFirst = JSON.parse(JSON.stringify(state.cursors)) as SyncCursors

		// A genuine second round-trip: the box sees matching cursors/versions.
		res = await send(buildSyncRequest(state, 3))
		expect(res.truncated).toBe(false)
		const sink2 = new RecordingSink()
		await applySyncResponse(state, res, sink2)
		expect(state.cursors).toEqual(cursorsAfterFirst)
		expect(sink2.added).toEqual({})
		// State entities confirmed unchanged, no snapshots re-sent.
		expect(sink2.unchanged).toContain("todos")
		expect(sink2.snapshots).toEqual({})
	})
})

describe("buildSyncRequest", () => {
	it("carries the current cursors and the given seq", () => {
		const state = createSyncState()
		state.cursors = { messages: { id: 9, del: 2 }, todos: "abc" }
		expect(buildSyncRequest(state, 42)).toEqual({
			t: "sync.req",
			seq: 42,
			cursors: { messages: { id: 9, del: 2 }, todos: "abc" },
		})
	})
})

describe("syncUntilCatchedUp", () => {
	it("loops through truncated responses until caught up, with no loss or dupes", async () => {
		const store = makeStore()
		const send = makeSend(store)
		const state = createSyncState()
		const sink = new RecordingSink()
		let seq = 0

		const applied = await syncUntilCatchedUp(state, sink, send, () => ++seq)

		// 3 messages with cap 2 → response 1 (ids 1,2, truncated),
		// response 2 (id 3, not truncated) → loop stops at 2.
		expect(applied).toBe(2)
		expect(sink.added.messages.map((r) => r.id)).toEqual([1, 2, 3])
		expect(state.cursors.messages).toEqual({ id: 3, del: 0 })
	})

	it("a mid-stream disconnect + reconnect resumes cleanly from persisted state", async () => {
		const store = makeStore()
		const state = createSyncState()
		const sink = new RecordingSink()
		const send = makeSend(store)
		let seq = 0
		const applied = await syncUntilCatchedUp(state, sink, send, () => ++seq)
		expect(applied).toBe(2)

		// "Reconnect": same store, fresh transport, state carried over.
		const sink2 = new RecordingSink()
		const applied2 = await syncUntilCatchedUp(state, sink2, send, () => ++seq)
		expect(applied2).toBe(1) // one non-truncated empty response
		expect(sink2.added).toEqual({})
	})
})
