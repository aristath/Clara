import { describe, expect, it } from "vitest"
import { createServer } from "node:http"
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { join } from "node:path"
import type { Settings } from "$lib/types/settings"
import { MarkdownMemoryStore } from "./markdown"
import { createMemoryStore } from "./factory"
import { markdownMemoryEngine } from "./markdown-config"
import { userDataDir } from "../core/users"
import { memoryVocabularyContext } from "./vocabulary-context"

export const markdownSettings: Settings = {
	llmBaseUrl: "http://unused.invalid/v1",
	llmApiKey: "test",
	defaultModel: "unused",
	contextSize: 0,
	workspace: "/tmp",
	mcpServers: [],
	memoryStore: { backend: "markdown", mem0: { userId: "markdown-tests", collectionName: "ordinary" } },
}
function settings(collection: string): Settings {
	return {
		...markdownSettings,
		memoryStore: {
			...markdownSettings.memoryStore,
			mem0: { ...markdownSettings.memoryStore?.mem0, collectionName: collection },
		},
	}
}

describe("Clara Markdown memory integration", () => {
	it("keeps newest-created listing and pagination stable after editing an older memory", async () => {
		const store = new MarkdownMemoryStore(settings("creation-order"))
		for (const [id, created_at] of [
			["older", "2025-01-01T00:00:00Z"],
			["newer", "2026-01-01T00:00:00Z"],
		])
			await store.engine.run("create", { id, body: `${id} memory.`, created_at })
		const ids = async (offset = 0) => (await store.list({ limit: 1, offset })).items.map((item) => item.id)
		expect(await ids()).toEqual(["newer"])
		expect(await ids(1)).toEqual(["older"])
		await store.update("older", { content: "An edited older memory." })
		expect(await ids()).toEqual(["newer"])
		expect(await ids(1)).toEqual(["older"])
	})

	it("rejects stale browser edits while retaining the latest standalone text and testimony", async () => {
		const store = new MarkdownMemoryStore(settings("stale-browser"))
		const saved = await store.store({ content: "An initial account.", originalAccount: "The initial words." })
		const opened = (await store.get(saved.id))!
		await store.update(saved.id, {
			content: "Clara corrected this account.",
			originalAccount: "Corrected words.",
			expectedHash: opened.hash,
		})
		const corrected = (await store.get(saved.id))!
		await expect(
			store.update(saved.id, {
				content: opened.content,
				originalAccount: "Older browser testimony.",
				expectedHash: opened.hash,
			}),
		).rejects.toMatchObject({ code: "conflict" })
		expect(await store.get(saved.id)).toEqual(corrected)
		await store.update(saved.id, { content: "A reviewed user correction.", expectedHash: corrected.hash })
		expect((await store.get(saved.id))?.originalAccounts).toEqual([{ text: "Corrected words." }])
	})

	it("uses native kind consistently with tool queries, including combined filters", async () => {
		const store = new MarkdownMemoryStore(settings("native-kind"))
		const experience = await store.store({
			kind: "experience",
			content: "A personal event.",
			metadata: { domain: "personal", theme: "family", kind: "unrelated-taxonomy" },
		})
		const lesson = await store.store({
			kind: "lesson",
			content: "A useful lesson.",
			metadata: { domain: "personal", theme: "work" },
		})
		await store.store({
			kind: "instruction",
			content: "An instruction.",
			metadata: { domain: "work", theme: "work" },
		})
		expect((await store.list({ filters: { kind: "experience" } })).items.map((item) => item.id)).toEqual([
			experience.id,
		])
		expect(
			(
				await store.list({
					filters: { kind: "experience,lesson", domain: "personal,work", theme: "family,work" },
				})
			).items
				.map((item) => item.id)
				.sort(),
		).toEqual([experience.id, lesson.id].sort())
		expect(
			(await store.list({ filters: { kind: "!experience", domain: "personal" } })).items.map((item) => item.id),
		).toEqual([lesson.id])
		expect((await store.list({ filters: { kind: "missing" } })).total).toBe(0)
	})
	it("requires explicit Markdown selection without changing stored settings", () => {
		expect(() => createMemoryStore({ ...markdownSettings, memoryStore: {} })).toThrow("Select Markdown files")
		expect(() => markdownMemoryEngine({ ...markdownSettings, memoryStore: { backend: undefined } })).toThrow(
			"Select Markdown files",
		)
		expect(createMemoryStore(markdownSettings)).toBeInstanceOf(MarkdownMemoryStore)
	})

	it("serves existing CRUD and metadata contracts through authoritative Markdown without inference", async () => {
		const store = new MarkdownMemoryStore(settings("crud"))
		const body = "  Literal Ελληνικά and ~/path, $HOME.\n\n"
		const stored = await store.store({
			content: body,
			tags: ["music"],
			metadata: { people: ["Dimitra"], active: true, year: 2008, details: { uncertain: true } },
		})
		const first = await store.get(stored.id)
		expect(first).toMatchObject({
			content: body,
			tags: ["music"],
			metadata: { people: ["Dimitra"], active: true, year: 2008, details: { uncertain: true } },
		})
		expect((await store.engine.run("taxonomies", undefined)).names).toEqual(["active", "people", "tags", "year"])
		expect((await store.list({ filters: { tags: ["music"] } })).items.map((m) => m.id)).toEqual([stored.id])
		await store.update(stored.id, { metadata: { year: 2009 } })
		expect((await store.get(stored.id))?.metadata).toMatchObject({ year: 2009, details: { uncertain: true } })
		await store.update(stored.id, { metadata: { domain: "personal" }, tags: [], replaceMetadata: true })
		expect((await store.get(stored.id))?.metadata).toEqual({ domain: "personal" })
		expect((await store.get(stored.id))?.content).toBe(body)
		await store.reinforce(stored.id, 0.2)
		expect((await store.get(stored.id))?.salience).toBe(0.2)
		expect((await store.stats()).totalMemories).toBe(1)
		expect((await store.pickRandomSeeds(1)).map((m) => m.id)).toEqual([stored.id])
		expect(await store.pickRandomSeeds(1, { userId: "someone-else" })).toEqual([])
		await store.delete(stored.id)
		expect(await store.get(stored.id)).toBeNull()
	})

	it("replaces nested metadata values without retaining removed fields", async () => {
		const store = new MarkdownMemoryStore(settings("nested-metadata"))
		const saved = await store.store({
			content: "A reusable fact.",
			metadata: { details: { keep: 1, remove: 2 }, untouched: { value: true } },
		})
		await store.update(saved.id, { metadata: { details: { keep: 3 } } })
		expect((await store.get(saved.id))?.metadata).toEqual({
			details: { keep: 3 },
			untouched: { value: true },
		})
		await store.update(saved.id, { metadata: { details: { replaced: true } }, replaceMetadata: true })
		expect((await store.get(saved.id))?.metadata).toEqual({
			details: { replaced: true },
		})
	})

	it("intersects independent OR filters, exclusions and pagination without semantic lookup", async () => {
		const store = new MarkdownMemoryStore(settings("filters"))
		for (const [domain, theme] of [
			["personal", "music"],
			["work", "music"],
			["personal", "travel"],
			["work", "other"],
		]) {
			await store.store({ content: `${domain} ${theme}`, metadata: { domain, theme } })
		}
		const result = await store.list({ filters: { domain: "personal, work", theme: "music, travel" }, limit: 2 })
		expect(result.total).toBe(3)
		expect(result.items).toHaveLength(2)
		expect((await store.list({ filters: { domain: "personal, work", theme: "missing, absent" } })).total).toBe(0)
		expect((await store.list({ filters: { domain: "!work" } })).total).toBe(2)
	})

	it("round-trips native dates, references and multiple values through ordinary UI metadata saves", async () => {
		const store = new MarkdownMemoryStore(settings("typed-ui-roundtrip"))
		const saved = await store.store({
			content: "The user remembers meeting a friend in 2008.",
			originalAccount: "I met them in 2008.\n```\nExact original words.\n```\n",
			taxonomies: {
				memory_type: [{ type: "text", text: "user-history" }],
				event_time: [{ type: "time", time: { date: "2008" } }],
				friends: [
					{ type: "reference", ref: "friend-a" },
					{ type: "reference", ref: "friend-b" },
				],
				people: [
					{ type: "text", text: "A" },
					{ type: "text", text: "B" },
				],
				nested: [
					{
						type: "list",
						items: [
							{ type: "reference", ref: "friend-a" },
							{ type: "time", time: { date: "2008" } },
						],
					},
				],
			},
		})
		const before = await store.engine.run("get", { id: saved.id })
		const visible = (await store.get(saved.id))!
		expect(visible.originalAccounts?.[0].text).toBe("I met them in 2008.\n```\nExact original words.\n```\n")
		await store.update(saved.id, {
			content: visible.content,
			metadata: visible.metadata as Record<string, unknown>,
			replaceMetadata: true,
		})
		const after = await store.engine.run("get", { id: saved.id })
		expect(after.record.taxonomies).toEqual(before.record.taxonomies)
		expect(after.record.body).toBe(before.record.body)
		await store.update(saved.id, { metadata: { event_time: { date: "2009" }, friends: ["friend-b", "friend-c"] } })
		const edited = await store.engine.run("get", { id: saved.id })
		expect(edited.record.taxonomies?.event_time).toEqual([{ type: "time", time: { date: "2009" } }])
		expect(edited.record.taxonomies?.friends).toEqual([
			{ type: "reference", ref: "friend-b" },
			{ type: "reference", ref: "friend-c" },
		])
		expect(
			(
				await store.engine.run("query", {
					all: [{ taxonomy: "event_time", op: "overlaps", value: { type: "time", time: { date: "2009" } } }],
				})
			).total,
		).toBe(1)
		await store.update(saved.id, { originalAccount: "Corrected original account." })
		expect((await store.get(saved.id))?.originalAccounts).toEqual([{ text: "Corrected original account." }])
		await store.update(saved.id, { originalAccount: null })
		expect((await store.get(saved.id))?.originalAccounts).toEqual([])
		expect((await store.get(saved.id))?.content).toBe(visible.content)
	})

	it("preserves deterministic ID query substring, tag, date, sorting and operator behavior", async () => {
		const store = new MarkdownMemoryStore(settings("ids"))
		const a = await store.store({
			content: "Dimitra records a song",
			tags: ["music", "family"],
			metadata: { domain: "personal", year: 2008, as_of: "2008-06" },
		})
		await store.store({
			content: "Eleni visits the garden",
			tags: ["garden"],
			metadata: { domain: "personal", year: 2010, as_of: "2010" },
		})
		expect(
			await store.queryIds({
				text: "RECORDS A",
				tagsAll: ["music"],
				tagsNone: ["garden"],
				dateFrom: "2008",
				dateTo: "2009",
			}),
		).toEqual([a.id])
		for (const [op, value] of [
			["eq", "2008"],
			["ne", "2009"],
			["contains", "008"],
			["starts_with", "20"],
			["ends_with", "08"],
			["gte", "2008"],
			["lte", "2008"],
			["gt", "2007"],
			["lt", "2009"],
			["in", ["2008"]],
			["not_in", ["2010"]],
			["exists", undefined],
		] as const) {
			const ids = await store.queryIds({
				tagsAny: ["music"],
				where: [
					{ field: "year", op, value: Array.isArray(value) ? [...value] : (value as string | undefined) },
				],
			})
			expect(ids, op).toEqual([a.id])
		}
		expect(await store.queryIds({ tagsAll: ["music"], where: [{ field: "missing", op: "not_exists" }] })).toEqual([
			a.id,
		])
		expect(await store.queryIds({ sort: [{ field: "year", direction: "asc" }], limit: 1 })).toEqual([a.id])
		expect(await store.queryIds({ limit: 0 })).toEqual([])
	})

	it("reads file edits and never imports previous memory directories", async () => {
		const store = new MarkdownMemoryStore(settings("manual"))
		const old = join(userDataDir("markdown-tests"), "legacy", "memories")
		mkdirSync(old, { recursive: true })
		const original = "Previous-format file, deliberately not imported.\n"
		writeFileSync(join(old, "old.md"), original)
		const saved = await store.store({ content: "An account", metadata: { domain: "old-value" } })
		const document = await store.engine.run("get", { id: saved.id })
		const path = join(store.engine.root, document.path)
		writeFileSync(path, readFileSync(path, "utf8").replace("old-value", "new-value"))
		expect((await store.get(saved.id))?.metadata).toEqual({ domain: "new-value" })
		expect(readFileSync(join(old, "old.md"), "utf8")).toBe(original)
		expect(existsSync(join(store.engine.root, "records", "old.md"))).toBe(false)
	})

	it("refreshes names in the unified collection without injecting entries", async () => {
		const config = settings("vocabulary")
		const first = await memoryVocabularyContext(config)
		expect(first).toContain('"names":[]')
		await new MarkdownMemoryStore(config).store({ content: "Test", metadata: { places: "Private place" } })
		const updated = await memoryVocabularyContext(config)
		expect(updated).toContain('"names":["places"]')
		expect(updated).not.toContain("Private place")
		expect(await memoryVocabularyContext({ ...config, memoryStore: {} })).toContain('"configured":false')
	})

	it("uses an explicit HTTP embedding service only for semantic recall, caches documents and exposes fallback honestly", async () => {
		let inputs: unknown[] = []
		const server = createServer((request, response) => {
			let data = ""
			request.on("data", (chunk: Buffer) => {
				data += chunk.toString()
			})
			request.on("end", () => {
				const body = JSON.parse(data) as { input: string | string[] }
				const values = Array.isArray(body.input) ? body.input : [body.input]
				inputs.push(...values)
				response.writeHead(200, { "Content-Type": "application/json" })
				response.end(JSON.stringify({ data: values.map((_, index) => ({ index, embedding: [1, 0] })) }))
			})
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		try {
			const address = server.address()
			if (!address || typeof address === "string") throw new Error("Missing embedding test address")
			const config = settings("embeddings")
			config.memoryStore!.mem0 = {
				...config.memoryStore!.mem0,
				embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
				embeddingModel: "test",
				embeddingDims: 2,
			}
			const store = new MarkdownMemoryStore(config)
			const saved = await store.store({ content: "Dimitra helped me", tags: ["support"] })
			await store.list({})
			expect(inputs).toEqual([])
			expect((await store.searchSimilar("support", { limit: 1 }))[0]).toMatchObject({
				id: saved.id,
				similarity: 1,
			})
			inputs = []
			await store.search("support", { limit: 1 })
			expect(inputs).toEqual(["support"])
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
	})
})
