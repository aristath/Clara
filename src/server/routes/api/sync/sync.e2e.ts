import { displayText, parseStoredContent } from "@clara/shared"
import { fixtureSession, fixtureMessage, fixtureRunRecord } from "$lib/server/chat/file-test-support"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { ServerType } from "@hono/node-server"
import { canonicalSha256Hex } from "@clara/pipe"
import type { SyncCursors } from "@clara/pipe"

/**
 * API-level e2e for POST /api/sync (SPEC §6): a REAL server on a random port,
 * Markdown chats and independent application state seeded in-process, cursors round-tripped over the wire.
 * Verifies the changefeed contract end-to-end: baseline, incremental no-op,
 * cascade-delete tombstones, idempotent replay, and settings redaction.
 */

let claraDir: string
let server: ServerType
let baseURL = ""
let cookie = ""

interface LogDelta {
	kind: "log"
	added: Record<string, unknown>[]
	deleted: number[]
	cursor: { id: number; del: number; upd?: number }
}
interface StateDelta {
	kind: "state"
	version: string
	snapshot?: Record<string, unknown>[]
}
type Delta = LogDelta | StateDelta
interface SyncResponse {
	entities: Record<string, Delta>
	batchSha256: string
	truncated: boolean
}

async function api(path: string, init?: RequestInit): Promise<Response> {
	return fetch(`${baseURL}${path}`, {
		...init,
		headers: { "content-type": "application/json", cookie, ...(init?.headers ?? {}) },
	})
}

async function sync(cursors: SyncCursors = {}, batchCap = 500): Promise<SyncResponse> {
	const res = await api("/api/sync", {
		method: "POST",
		body: JSON.stringify({ cursors, batchCap }),
	})
	expect(res.ok).toBe(true)
	return (await res.json()) as SyncResponse
}

function resCursors(res: SyncResponse): SyncCursors {
	const out: Record<string, { id: number; del: number } | string> = {}
	for (const [entity, delta] of Object.entries(res.entities)) {
		out[entity] = delta.kind === "log" ? delta.cursor : delta.version
	}
	return out
}

function logDeltaOf(res: SyncResponse, entity: string): LogDelta {
	const delta = res.entities[entity]
	if (delta?.kind !== "log") throw new Error(`${entity} missing or not a log delta`)
	return delta
}

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-sync-"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: claraDir + "/playbooks",
	}))

	const { createApp } = await import("../../../app")
	const app = createApp()
	const { serve } = await import("@hono/node-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	const login = await api("/api/auth/login", {
		method: "POST",
		body: JSON.stringify({ userId: "user-1", pin: "0000" }),
	})
	expect(login.ok).toBe(true)
	cookie = login.headers.get("set-cookie")?.split(";")[0] ?? ""
}, 120_000)

afterAll(async () => {
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

describe("POST /api/sync (pipe changefeed e2e)", () => {
	it("baseline sync on an empty user is well-formed with a verifiable checksum", async () => {
		const res = await sync()
		expect(res.truncated).toBe(false)
		for (const entity of [
			"messages",
			"runs",
			"todos",
			"sessions",
			"events",
			"assets",
			"settings",
			"identity",
			"status",
		]) {
			expect(res.entities[entity]).toBeDefined()
		}
		expect(res.batchSha256).toBe(await canonicalSha256Hex(res.entities))
	})

	it("reports seeded rows, then no-ops with the returned cursors", async () => {
		// Seed through the same in-process handles the server uses.
		const { chatStore } = await import("$lib/server/chat/file-store")
		const files = chatStore("user-1")
		fixtureSession(files, "s-e2e", "E2E session", 1, 1, null)
		fixtureMessage(files, "s-e2e", "user", "first", Date.now())
		fixtureMessage(files, "s-e2e", "assistant", "second", Date.now())
		fixtureRunRecord(files, "run-e2e", "E2E run", "s-e2e", "done", 1, 1)

		const { getTodoHandle } = await import("$lib/server/todos/store")
		getTodoHandle().createItem({ title: "E2E todo", priority: "low" })

		const before = await sync()
		const messages = logDeltaOf(before, "messages")
		expect(messages.added.map((m) => displayText(parseStoredContent(m.content as string)))).toEqual([
			"first",
			"second",
		])
		expect(logDeltaOf(before, "runs").added[0].id).toBe("run-e2e")
		expect((before.entities.todos as StateDelta).snapshot?.some((t) => t.title === "E2E todo")).toBe(true)

		// Incremental: cursors in, nothing out, versions stable.
		const after = await sync(resCursors(before))
		expect(logDeltaOf(after, "messages").added).toEqual([])
		expect(logDeltaOf(after, "messages").deleted).toEqual([])
		expect((after.entities.todos as StateDelta).snapshot).toBeUndefined()
		expect((after.entities.todos as StateDelta).version).toBe((before.entities.todos as StateDelta).version)
	})

	it("session delete cascades to message tombstones exactly once", async () => {
		const { chatStore } = await import("$lib/server/chat/file-store")
		const files = chatStore("user-1")

		const before = await sync()
		fixtureSession(files, "s-del", "Doomed", 1, 1, null)
		fixtureMessage(files, "s-del", "user", "a", Date.now())
		fixtureMessage(files, "s-del", "user", "b", Date.now())

		const withRows = await sync(resCursors(before))
		files.delete("s-del")

		const after = await sync(resCursors(withRows))
		expect(logDeltaOf(after, "messages").deleted).toHaveLength(2)

		// Replay: no repeat.
		const replay = await sync(resCursors(after))
		expect(logDeltaOf(replay, "messages").deleted).toEqual([])
	})

	it("redacts secrets from the settings projection", async () => {
		const prefs = await api("/api/settings/device", {
			method: "POST",
			body: JSON.stringify({
				defaultModel: "e2e-model",
				llmBaseUrl: "http://localhost:9",
				llmApiKey: "e2e-secret-key-xyz",
				mcpServers: [{ name: "e2e-secret-mcp", url: "http://localhost:9999" }],
			}),
		})
		expect(prefs.ok).toBe(true)

		const res = await sync()
		const settings = res.entities.settings as StateDelta
		const snapshot = settings.snapshot?.[0]
		expect(snapshot?.defaultModel).toBe("e2e-model")
		const serialized = JSON.stringify(settings.snapshot)
		expect(serialized).not.toContain("e2e-secret-key-xyz")
		expect(serialized).not.toContain("e2e-secret-mcp")
	})
})
