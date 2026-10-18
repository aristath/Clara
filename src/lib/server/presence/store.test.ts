import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { runWithUserContext, DEFAULT_USER_ID } from "../core/users"
import { presenceStore, PresenceStore } from "./store"

describe("presence persistence", () => {
	it("preserves original text, timestamps and all history across store restarts", () => {
		const directory = mkdtempSync(join(tmpdir(), "presence-store-"))
		const first = new PresenceStore(directory)
		const text = "  I’m angry after talking to John.\n\n---\nI need quiet.\n"
		const saved = first.write(text, "first", 1_000)
		for (let i = 0; i < 8; i++) first.write(`Later ${i}`, `call-${i}`, 2_000 + i)
		const restarted = new PresenceStore(directory)
		expect(restarted.read(saved.id)).toEqual({ ...saved, text, created_at: "1970-01-01T00:00:01.000Z" })
		expect(readFileSync(join(directory, saved.id + ".md"), "utf8")).toContain(text)
		expect(restarted.list(5).entries.map((e) => e.text)).toEqual([
			"Later 7",
			"Later 6",
			"Later 5",
			"Later 4",
			"Later 3",
		])
		const page = restarted.list(5)
		expect(restarted.list(5, page.next_before!).entries).toHaveLength(4)
		expect(readdirSync(directory).filter((n) => n.endsWith(".md"))).toHaveLength(9)
	})
	it("isolates profiles and shares SOUL ownership with generic autonomy", () => {
		const entry = runWithUserContext(DEFAULT_USER_ID, () => presenceStore().write("My own state"))
		expect(runWithUserContext("clara", () => presenceStore().read(entry.id))).toEqual(entry)
		expect(runWithUserContext("another-profile", () => presenceStore().list().entries)).toEqual([])
	})
	it("publishes complete concurrent writes and deduplicates replay even after restart", async () => {
		const directory = mkdtempSync(join(tmpdir(), "presence-concurrent-"))
		await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				Promise.resolve().then(() => new PresenceStore(directory).write(`state ${i}`, `call ${i}`, 1_000)),
			),
		)
		const store = new PresenceStore(directory)
		const original = store.write("same state", "stable invocation", 2_000)
		expect(new PresenceStore(directory).write("same state", "stable invocation", 3_000)).toEqual(original)
		expect(store.list(30).entries).toHaveLength(21)
		expect(() => store.write("different text", "stable invocation")).toThrow("different presence text")
	})
	it("reports damaged history, rejects unsafe ids and rejects empty writes", () => {
		const directory = mkdtempSync(join(tmpdir(), "presence-damaged-"))
		writeFileSync(join(directory, "a".repeat(64) + ".md"), "damaged")
		const store = new PresenceStore(directory)
		expect(store.list().warnings).toHaveLength(1)
		expect(() => store.read("../outside")).toThrow("Invalid presence entry")
		expect(() => store.write("  ")).toThrow("empty")
		expect(() => store.list(10, "missing")).toThrow("cursor")
	})
})
