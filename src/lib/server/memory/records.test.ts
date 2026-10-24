import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import { runWithUserContext } from "../core/users"
import { chatStore } from "../chat/file-store"
import { MarkdownMemoryStore } from "./markdown"
import { markdownMemoryEngine } from "./markdown-config"
import { createMemoryRecord, patchMemoryRecord, memoryText } from "./records"
import { memoryBody, originalAccounts } from "./user-history"

const history = () => ({
	title: "A book recommendation from Mary",
	body: "At a library workshop, John saw Mary’s book recommendation and borrowed it without a plan.",
	taxonomies: { memory_type: [{ type: "text" as const, text: "user-history" }] },
})
const settings = (user: string) =>
	({ memoryStore: { backend: "markdown", mem0: { userId: user, collectionName: "unified" } } }) as Settings
function chat() {
	const files = chatStore(),
		id = randomUUID()
	files.create({
		format: 1,
		id,
		name: "Memory",
		name_source: "manual",
		created_at: 1,
		updated_at: 1,
		agent_id: null,
		archived_at: null,
		meta: {},
	})
	const context = files.appendMessage(
		id,
		"assistant",
		"<think>Unconfirmed speculation</think>Did you plan to borrow the book?",
	)!
	const source = files.appendMessage(id, "user", "  Είδα το βιβλίο και σκέφτηκα ότι ήταν χρήσιμο. Χωρίς σχέδιο.\r\n```\n~/notes\n```\n")!
	return { files, id, source, context }
}

describe("unified memory publication", () => {
	it("keeps arbitrary Markdown and Unicode literal across capture, summary edits and evidence replacement", async () => {
		const engine = markdownMemoryEngine(settings("literal-memory"))
		const text =
			"A remembered template 😀.\n\n## Original accounts — verbatim\n\nThis is part of the memory.\n\n## Context references\n\nMore memory text."
		const saved = await createMemoryRecord(
			engine,
			{ title: "Remembered template", body: text },
			{ original_account: "Exact original testimony.\n```\n## Memory\n```" },
		)
		const first = await engine.run("get", { id: saved.id })
		expect(memoryText(first.record)).toBe(text)
		expect(originalAccounts(first.record.body!)).toEqual([
			{ text: "Exact original testimony.\n```\n## Memory\n```" },
		])
		const revised = `${text}\nA further detail 🐶.`
		await patchMemoryRecord(engine, saved.id, first.hash, { body: revised, title: "Updated template" })
		const next = await engine.run("get", { id: saved.id })
		expect(memoryText(next.record)).toBe(revised)
		expect(originalAccounts(next.record.body!)).toEqual(originalAccounts(first.record.body!))
		await patchMemoryRecord(
			engine,
			saved.id,
			next.hash,
			{},
			{ evidence: { original_account: "New original words." } },
		)
		const last = await engine.run("get", { id: saved.id })
		expect(memoryText(last.record)).toBe(revised)
		expect(originalAccounts(last.record.body!)).toEqual([{ text: "New original words." }])
	})

	it("reads existing documents and treats document-shaped input as literal memory text", async () => {
		const engine = markdownMemoryEngine(settings("existing-memory-text"))
		const body = memoryBody({ title: "Existing memory", memory: "An existing standalone account." }, [
			{ text: "Original existing words." },
		]).replace(/<!-- clara-memory-summary-bytes:\d+ -->\n/, "")
		const existing = await engine.run("create", { title: "Existing memory", body })
		const before = await engine.run("get", { id: existing.id })
		expect(memoryText(before.record)).toBe("An existing standalone account.")
		const literal = await createMemoryRecord(engine, { title: "A document template", body })
		expect(memoryText((await engine.run("get", { id: literal.id })).record)).toBe(body)
		await patchMemoryRecord(engine, existing.id, before.hash, { body })
		const after = await engine.run("get", { id: existing.id })
		expect(memoryText(after.record)).toBe(body)
		expect(originalAccounts(after.record.body!)).toEqual([{ text: "Original existing words." }])
	})
	it("saves verified testimony and selected context in the same store as unlabelled memories, with compact recall", async () =>
		runWithUserContext("unified-capture", async () => {
			const config = settings("unified-capture"),
				engine = markdownMemoryEngine(config)
			const { files, id, source, context } = chat()
			const saved = await createMemoryRecord(
				engine,
				history(),
				{
					source_messages: [{ session_id: id, message_id: source.id }],
					context_messages: [{ session_id: id, message_id: context.id }],
				},
				{ files },
			)
			expect(saved.id).toMatch(/^[a-f0-9]{64}$/)
			const doc = await engine.run("get", { id: saved.id })
			expect(doc.record.body).toContain(
				source.content.parts[0].type === "text" ? source.content.parts[0].text : "missing",
			)
			expect(doc.record.body).not.toContain("Unconfirmed speculation")
			expect(doc.record.sources).toMatchObject([
				{ message_id: source.id },
				{ message_id: context.id, kind: "context", role: "assistant" },
			])
			expect(memoryText(doc.record)).toBe(history().body)
			const store = new MarkdownMemoryStore(config)
			const knowledge = await store.store({ content: "John prefers direct communication." })
			expect((await store.list({})).items).toHaveLength(2)
			expect((await store.get(saved.id))?.content).toBe(history().body)
			expect((await store.get(knowledge.id))?.metadata).toEqual({})
		}))
	it("replays identical operations after chats are deleted and rejects changed or edited publications", async () =>
		runWithUserContext("unified-retry", async () => {
			const engine = markdownMemoryEngine(settings("unified-retry")),
				{ files, id, source } = chat()
			const evidence = {
				operation_id: randomUUID(),
				source_messages: [{ session_id: id, message_id: source.id }],
			}
			const saved = await createMemoryRecord(engine, history(), evidence, { files })
			files.delete(id)
			expect(await createMemoryRecord(engine, history(), evidence, { files })).toMatchObject({
				id: saved.id,
				replayed: true,
			})
			await expect(
				createMemoryRecord(engine, { ...history(), body: "Different summary" }, evidence, { files }),
			).rejects.toThrow("different or edited")
			const path = join(engine.root, saved.path)
			writeFileSync(path, readFileSync(path, "utf8").replace("without a plan", "with a plan"))
			await expect(createMemoryRecord(engine, history(), evidence, { files })).rejects.toThrow(
				"different or edited",
			)
		}))
	it("replays the normalized engine representation without false conflicts", async () =>
		runWithUserContext("unified-normalized", async () => {
			const engine = markdownMemoryEngine(settings("unified-normalized"))
			const record = {
				title: "Preference",
				body: "",
				kind: "",
				links: [],
				sources: [],
				taxonomies: {
					tags: [
						{ type: "text" as const, text: " direct " },
						{ type: "text" as const, text: "direct" },
					],
				},
			}
			const evidence = { operation_id: randomUUID() }
			const first = await createMemoryRecord(engine, record, evidence)
			expect(await createMemoryRecord(engine, record, evidence)).toMatchObject({ id: first.id, replayed: true })
		}))

	it.each(["", " \t\n "])("replays empty text taxonomy values %j without changing the saved record", async (text) =>
		runWithUserContext("unified-empty-text", async () => {
			const engine = markdownMemoryEngine(settings(`unified-empty-text-${text.length}`))
			const record = {
				title: "Preference",
				body: "John prefers direct communication.",
				taxonomies: {
					tags: [{ type: "text" as const, text }],
					details: [{ type: "list" as const, items: [{ type: "text" as const, text }] }],
				},
			}
			const evidence = { operation_id: randomUUID() }
			const first = await createMemoryRecord(engine, record, evidence)
			const original = await engine.run("get", { id: first.id })
			expect(original.record.taxonomies?.tags).toEqual([{ type: "text" }])
			expect(await createMemoryRecord(engine, record, evidence)).toMatchObject({
				id: first.id,
				hash: first.hash,
				replayed: true,
			})
			expect(await engine.run("get", { id: first.id })).toEqual(original)
			expect((await engine.run("stats", undefined)).records).toBe(1)
		}),
	)

	it("publishes competing identical operations once without semantic merging", async () =>
		runWithUserContext("unified-race", async () => {
			const engine = markdownMemoryEngine(settings("unified-race")),
				evidence = { operation_id: randomUUID(), original_account: "I saw the book and thought it looked useful." }
			const saved = await Promise.all(
				Array.from({ length: 4 }, () => createMemoryRecord(engine, history(), evidence)),
			)
			expect(new Set(saved.map((x) => x.id)).size).toBe(1)
			expect(saved.filter((x) => !x.replayed)).toHaveLength(1)
			const another = await createMemoryRecord(engine, history(), { ...evidence, operation_id: randomUUID() })
			expect(another.id).not.toBe(saved[0].id)
		}))
	it("preserves testimony and sources across native and API summary edits, rejecting stale patches", async () =>
		runWithUserContext("unified-edit", async () => {
			const config = settings("unified-edit"),
				engine = markdownMemoryEngine(config)
			const saved = await createMemoryRecord(engine, history(), { original_account: "  Original Ελληνικά\r\n" })
			const original = await engine.run("get", { id: saved.id })
			await patchMemoryRecord(engine, saved.id, original.hash, {
				body: "John recalls Mary’s book recommendation.",
			})
			await expect(
				patchMemoryRecord(engine, saved.id, original.hash, { title: "Stale edit" }),
			).rejects.toMatchObject({ code: "conflict" })
			await new MarkdownMemoryStore(config).update(saved.id, {
				content: "John noticed Mary’s book recommendation at a library workshop.",
				metadata: { topic: "first impression" },
			})
			await new MarkdownMemoryStore(config).update(saved.id, {
				metadata: { topics: "first impression" },
				replaceMetadata: true,
			})
			const current = await engine.run("get", { id: saved.id })
			expect(memoryText(current.record)).toBe("John noticed Mary’s book recommendation at a library workshop.")
			expect(current.record.body).toContain("  Original Ελληνικά\r\n")
			await patchMemoryRecord(
				engine,
				saved.id,
				current.hash,
				{
					body: "An explicitly corrected memory.",
					taxonomies: { memory_type: [{ type: "text", text: "lesson" }] },
				},
				{ evidence: { original_account: "Explicitly corrected account" } },
			)
			const revised = await engine.run("get", { id: saved.id })
			expect(revised.record.body).toContain("Explicitly corrected account")
			expect(revised.record.sources).toBeUndefined()
			expect(revised.record.taxonomies?.memory_type).toEqual([{ type: "text", text: "lesson" }])
		}))
	it("allows categorizing and recategorizing memories through native patches and API edits", async () =>
		runWithUserContext("unified-promotion", async () => {
			const config = settings("unified-promotion"),
				engine = markdownMemoryEngine(config)
			const saved = await createMemoryRecord(engine, { title: "A fact", body: "An ordinary fact." })
			await patchMemoryRecord(engine, saved.id, saved.hash!, {
				taxonomies: { memory_type: [{ type: "text", text: "user-history" }] },
			})
			const store = new MarkdownMemoryStore(config)
			await store.update(saved.id, { metadata: { memory_type: ["workshop", "household"] } })
			expect((await store.get(saved.id))?.metadata).toMatchObject({ memory_type: ["workshop", "household"] })
			await store.update(saved.id, { metadata: {}, replaceMetadata: true })
			expect((await engine.run("get", { id: saved.id })).record.taxonomies?.memory_type).toBeUndefined()
		}))

	it("refuses locked, assistant, invented and cross-user original sources, while explicitly unsourced accounts remain marked", async () =>
		runWithUserContext("unified-privacy", async () => {
			const engine = markdownMemoryEngine(settings("unified-privacy")),
				{ files, id, source, context } = chat()
			for (const message_id of [context.id, source.id + 1000])
				await expect(
					createMemoryRecord(
						engine,
						history(),
						{ source_messages: [{ session_id: id, message_id }] },
						{ files },
					),
				).rejects.toThrow("original, final user")
			await expect(
				runWithUserContext("someone-else", () =>
					createMemoryRecord(
						engine,
						history(),
						{ source_messages: [{ session_id: id, message_id: source.id }] },
						{ files },
					),
				),
			).rejects.toThrow("requesting user")
			files.update(id, (row) => {
				row.metadata.meta = { privacy: { private: true } }
			})
			await expect(
				createMemoryRecord(
					engine,
					history(),
					{ source_messages: [{ session_id: id, message_id: source.id }] },
					{ files },
				),
			).rejects.toThrow("locked")
			const saved = await createMemoryRecord(engine, history(), { original_account: "Exact supplied words" })
			expect((await engine.run("get", { id: saved.id })).record.body).toContain(
				"no verified chat source reference",
			)
		}))
	it("treats prototype-shaped metadata keys as literal data", async () =>
		runWithUserContext("unified-literal-metadata", async () => {
			const engine = markdownMemoryEngine(settings("unified-literal-metadata"))
			const saved = await createMemoryRecord(engine, { title: "Literal metadata", body: "A fact." })
			await patchMemoryRecord(
				engine,
				saved.id,
				saved.hash!,
				JSON.parse('{"extra":{"__proto__":{"memoryPolluted":true}}}') as Record<string, unknown>,
			)
			expect(Object.hasOwn(Object.prototype, "memoryPolluted")).toBe(false)
			expect((await engine.run("get", { id: saved.id })).record.extra?.__proto__).toEqual({
				memoryPolluted: true,
			})
		}))

	it("accepts open categories and keeps attached originals separate from generated prose", async () =>
		runWithUserContext("unified-contract", async () => {
			const engine = markdownMemoryEngine(settings("unified-contract"))
			const labelled = await createMemoryRecord(
				engine,
				{
					title: "A lesson",
					body: "A useful lesson.",
					taxonomies: {
						memory_type: [
							{ type: "text", text: "lesson" },
							{ type: "text", text: "household" },
						],
					},
				},
				{ original_account: "Original account" },
			)
			expect((await engine.run("get", { id: labelled.id })).record.taxonomies?.memory_type).toHaveLength(2)
			await createMemoryRecord(engine, history())

			const nativeName = await createMemoryRecord(
				engine,
				{ ...history(), body: "A memory about Μαίρη, preserving her preferred spelling." },
				{ original_account: "Her name is Μαίρη." },
			)
			expect((await engine.run("get", { id: nativeName.id })).record.body).toContain("Μαίρη")
			await createMemoryRecord(
				engine,
				{ ...history(), body: "## Original accounts — verbatim\n\nA heading in the memory." },
				{ original_account: "Original" },
			)
		}))
})

it("creates title-free memories with evidence and preserves literal bodies through edits", async () => {
	const config = settings("title-free"),
		engine = markdownMemoryEngine(config)
	const text = "John prefers illustrated library books."
	const saved = await createMemoryRecord(engine, { body: text }, { original_account: "I prefer illustrated library books." })
	const first = await engine.run("get", { id: saved.id })
	expect(first.record.title).toBeUndefined()
	expect(memoryText(first.record)).toBe(text)
	expect(originalAccounts(first.record.body!)).toHaveLength(1)
	await patchMemoryRecord(engine, saved.id, first.hash, { body: "John prefers books." })
	const next = await engine.run("get", { id: saved.id })
	expect(next.record.title).toBeUndefined()
	expect(memoryText(next.record)).toBe("John prefers books.")
	expect(originalAccounts(next.record.body!)).toEqual(originalAccounts(first.record.body!))
	const store = new MarkdownMemoryStore(config)
	const raw = await store.store({ content: text })
	expect((await store.get(raw.id))?.title).toBeUndefined()
	await store.update(raw.id, { content: "John prefers maps.", title: "" })
	expect((await store.get(raw.id))?.title).toBeUndefined()
	await expect(engine.run("create", { kind: "person" })).rejects.toThrow("title or nonempty body")
})
