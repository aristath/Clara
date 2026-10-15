import { afterEach, describe, expect, it } from "vitest"
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runWithUserContext } from "../core/users"
import { MarkdownMemoryEngine, MemoryEngineError, userMemoryEngine } from "./markdown-engine"

afterEach(() => {
	delete process.env.MEMORY_EMBEDDING_BASE
	delete process.env.MEMORY_EMBEDDING_MODEL
})

describe("external Markdown memory engine", () => {
	it("stores exact accounts, discovers taxonomies, queries typed metadata and protects conflicting edits", async () => {
		await runWithUserContext("memory-owner", async () => {
			const engine = userMemoryEngine()
			const body = "An account with $HOME, ~/literal, `backticks` and Ελληνικά.\n"
			const saved = await engine.run("create", {
				id: "session-2008",
				title: "A recording session",
				body,
				taxonomies: {
					people: [{ type: "text", text: "Dimitra" }],
					event_time: [{ type: "time", time: { date: "2008" } }],
				},
				sources: [{ session_id: "chat-example", message_id: 42 }],
			})
			expect(saved.path).toBe("records/session-2008.md")
			const vocabulary = await engine.run("taxonomies", undefined)
			expect(vocabulary.names).toEqual(["event_time", "people"])
			expect(vocabulary).not.toHaveProperty("entries")
			const query = await engine.run("query", {
				all: [{ taxonomy: "people", op: "eq", value: { type: "text", text: "Dimitra" } }],
			})
			expect(query.items.map((item) => item.id)).toEqual([saved.id])
			expect(query.exhaustive).toBe(true)
			const original = await engine.run("get", { id: saved.id })
			expect(original.record.body).toBe(body)
			expect(original.record.sources).toEqual([{ session_id: "chat-example", message_id: 42 }])
			await engine.run("patch", {
				id: saved.id,
				expected_hash: original.hash,
				changes: { title: "An updated title" },
			})
			await expect(engine.run("delete", { id: saved.id, expected_hash: original.hash })).rejects.toMatchObject({
				code: "conflict",
			})
			expect((await engine.run("get", { id: saved.id })).record.body).toBe(body)
			const file = readFileSync(join(engine.root, saved.path), "utf8")
			writeFileSync(join(engine.root, saved.path), file.replace("An updated title", "A manual edit"))
			expect((await engine.run("query", { text: "manual edit" })).items[0]?.id).toBe(saved.id)
			const current = await engine.run("get", { id: saved.id })
			await engine.run("delete", { id: saved.id, expected_hash: current.hash })
			await expect(engine.run("get", { id: saved.id })).rejects.toBeInstanceOf(MemoryEngineError)
		})
	})

	it("keeps caller collections isolated, including concurrent requests", async () => {
		const engines = ["memory-alice", "memory-bob"].map((user) => runWithUserContext(user, () => userMemoryEngine()))
		await Promise.all(
			engines.map((engine, i) =>
				engine.run("create", { id: "same-id", title: `Owner ${i}`, body: `Private ${i}` }),
			),
		)
		const records = await Promise.all(engines.map((engine) => engine.run("get", { id: "same-id" })))
		expect(records.map((document) => document.record.body)).toEqual(["Private 0", "Private 1"])
		await Promise.all(
			Array.from({ length: 4 }, (_, i) =>
				engines[0].run("create", { id: `concurrent-${i}`, title: `Concurrent ${i}` }),
			),
		)
		expect((await engines[0].run("stats", undefined)).records).toBe(5)
		expect((await engines[1].run("stats", undefined)).records).toBe(1)
	})

	it("supports relationship traversal, opt-in entries, batch reads and explicit semantic degradation", async () => {
		const engine = runWithUserContext("memory-graph", () => userMemoryEngine())
		await engine.run("create", { id: "person", title: "Dimitra", kind: "person" })
		await engine.run("create", {
			id: "account",
			title: "Recording music",
			taxonomies: { people: [{ type: "reference", ref: "person" }] },
		})
		expect((await engine.run("traverse", { id: "person", direction: "incoming" })).edges).toEqual([
			{ from: "account", to: "person", relation: "taxonomy:people", resolved: true },
		])
		expect((await engine.run("entries", { name: "people" })).items).toEqual([
			{ value: { type: "reference", ref: "person" }, count: 1 },
		])
		const batch = await engine.run("get-many", { ids: ["account", "missing"] })
		expect(batch.items.map((item) => item.record.id)).toEqual(["account"])
		expect(batch.missing).toEqual(["missing"])
		process.env.MEMORY_EMBEDDING_BASE = "http://127.0.0.1:1/v1"
		process.env.MEMORY_EMBEDDING_MODEL = "unreachable"
		const result = await engine.run("search", { text: "recording", mode: "semantic" })
		expect(result.mode).toBe("lexical")
		expect(result.degraded?.length).toBeGreaterThan(0)
		expect(result.items[0]?.id).toBe("account")
	})

	it("rejects symlink collection roots and honours cancellation before spawning", async () => {
		const root = runWithUserContext("memory-boundaries", () => userMemoryEngine()).root
		mkdirSync(join(root, "real"), { recursive: true })
		const path = join(root, "linked")
		symlinkSync(join(root, "real"), path)
		await expect(new MarkdownMemoryEngine(path).run("stats", undefined)).rejects.toThrow("symlink")
		const aborted = AbortSignal.abort(new Error("Caller cancelled"))
		await expect(new MarkdownMemoryEngine(root).run("stats", undefined, { signal: aborted })).rejects.toThrow(
			"Caller cancelled",
		)
	})
})
