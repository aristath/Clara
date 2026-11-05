import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import type { Settings } from "@clara/shared"
import { markdownMemoryEngine } from "./markdown-config"
import { createMemoryRecord, patchMemoryRecord, memoryText } from "./records"

it("publishes concurrent retries once and rejects changed input for the same operation", async () => {
	const engine = markdownMemoryEngine({
		memoryEngine: "legacy",
		memoryStore: { userId: "publication", collectionName: "retries" },
	} as Settings)
	const operation = { operation_id: randomUUID() }
	const saved = await Promise.all(
		Array.from({ length: 4 }, () =>
			createMemoryRecord(engine, { body: "Literal Ελληνικά ~/notes\n```\ntext\n```" }, operation),
		),
	)
	expect(new Set(saved.map((r) => r.id)).size).toBe(1)
	expect(saved.filter((r) => !r.replayed)).toHaveLength(1)
	await expect(createMemoryRecord(engine, { body: "Different" }, operation)).rejects.toThrow("different or edited")
	const document = await engine.run("get", { id: saved[0].id })
	expect(memoryText(document.record)).toContain("Literal Ελληνικά ~/notes")
	expect(document.record.sources).toBeUndefined()
})

it("edits literal memory text and rejects stale changes", async () => {
	const engine = markdownMemoryEngine({
		memoryEngine: "legacy",
		memoryStore: { userId: "publication", collectionName: "existing" },
	} as Settings)
	const saved = await engine.run("create", {
		body: "Old text",
	})
	const first = await engine.run("get", { id: saved.id })
	await patchMemoryRecord(engine, saved.id, first.hash, { body: "Updated 🐶", title: "New" })
	const next = await engine.run("get", { id: saved.id })
	expect(memoryText(next.record)).toBe("Updated 🐶")
	expect(next.record.body).toBe("Updated 🐶")
	expect(next.record.title).toBe("New")
	await expect(patchMemoryRecord(engine, saved.id, first.hash, { body: "Stale" })).rejects.toMatchObject({
		code: "conflict",
	})
})
