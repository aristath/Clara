import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { chatStore } from "../chat/file-store"
import { runWithUserContext } from "../core/users"
import { prepareAccounts } from "./accounts"
import { resolveContextSources, validateContextSources, verifyContextSources } from "./context"
import { saveMemory, standaloneMemory } from "./store"
import { saveMarkdownLegacyMemory } from "./markdown-store"

function fixture() {
	const files = chatStore(),
		id = randomUUID()
	files.create({
		format: 1,
		id,
		name: "Context",
		name_source: "manual",
		created_at: 1,
		updated_at: 1,
		agent_id: null,
		archived_at: null,
		meta: {},
	})
	const support = files.appendMessage(id, "user", "We attended a library workshop. Her name is Mary.")!
	const question = files.appendMessage(
		id,
		"assistant",
		"<think>Hidden speculation</think>Did you plan to borrow the book?",
	)!
	const account = files.appendMessage(id, "user", "  Είδα το βιβλίο και σκέφτηκα ότι ήταν χρήσιμο. Δεν είχα σχέδιο.\r\n")!
	const refs = [support, question].map((row) => ({ session_id: id, message_id: row.id }))
	return { files, id, account, support, question, refs }
}

describe("legacy context provenance", () => {
	it("fingerprints only selected visible parts and labels assistant context separately", () => {
		const { files, refs, question, id } = fixture()
		const context = resolveContextSources(refs, files)
		expect(context.map((source) => source.role)).toEqual(["user", "assistant"])
		expect(context[1]).toMatchObject({ session_id: id, message_id: question.id, part: 0 })
		expect(context.every((source) => /^[a-f0-9]{64}$/.test(source.sha256))).toBe(true)
		expect(JSON.stringify(context)).not.toMatch(/Hidden speculation|Did you plan|Library workshop/)
		expect(validateContextSources(context)).toEqual(context)
		expect(() => verifyContextSources(context, files)).not.toThrow()
		files.updateMessage(id, question.id, (row) => {
			row.content.parts = [
				{ type: "text", text: "<think>Different hidden reasoning</think>Did you plan to borrow the book?" },
			]
		})
		expect(() => verifyContextSources(context, files)).not.toThrow()
		files.updateMessage(id, question.id, (row) => {
			row.content.parts = [{ type: "text", text: "A changed visible question" }]
		})
		expect(() => verifyContextSources(context, files)).toThrow(/Context differs/)
	})
	it("refuses malformed, invented, incomplete, duplicate, streaming, locked and cross-user context", () => {
		const { files, refs, id } = fixture()
		const context = resolveContextSources(refs, files)
		for (const value of [
			null,
			{},
			[{ ...context[0], role: "tool" }],
			[{ ...context[0], sha256: "fake" }],
			[{ ...context[0], extra: true }],
			[context[0], context[0]],
		])
			expect(() => validateContextSources(value)).toThrow()
		for (const changes of [
			{ role: "assistant" },
			{ sha256: "0".repeat(64) },
			{ part: 999 },
			{ recorded_at: new Date(0).toISOString() },
		])
			expect(() => verifyContextSources(validateContextSources([{ ...context[0], ...changes }]), files)).toThrow(
				/differs/,
			)
		const streaming = files.appendMessage(id, "assistant", "Not final", { state: "streaming" })!
		expect(() => resolveContextSources([{ session_id: id, message_id: streaming.id }], files)).toThrow(/final/)
		const hidden = files.appendMessage(id, "assistant", "<think>Only private reasoning</think>")!
		expect(() => resolveContextSources([{ session_id: id, message_id: hidden.id }], files)).toThrow(/visible text/)
		expect(() => runWithUserContext("other-context-user", () => resolveContextSources(refs, files))).toThrow(
			/requesting user/,
		)
		expect(() => resolveContextSources([{ session_id: randomUUID(), message_id: 1 }], files)).toThrow(/not found/)
		files.update(id, (chat) => {
			chat.metadata.meta = { privacy: { private: true } }
		})
		expect(() => resolveContextSources(refs, files)).toThrow(/locked/)
	})
	it.each([false, true])(
		"saves contextual memory first, preserving originals and replay safety (engine=%s)",
		async (engine) => {
			const { files, id, account, refs, support } = fixture()
			const args = {
				capture_id: randomUUID(),
				accounts: prepareAccounts({ sources: [{ session_id: id, message_id: account.id }] }, files),
				context: resolveContextSources(refs, files),
				metadata: {
					title: "A book recommendation at a library workshop",
					memory: "At a library workshop, John saw Mary’s book recommendation and borrowed it without planning ahead.",
					people: ["John", "Mary"],
					tags: ["library"],
				},
			}
			const save = (input: typeof args) =>
				engine
					? saveMarkdownLegacyMemory(input, { memoryStore: { backend: "markdown" } } as never, files)
					: Promise.resolve(saveMemory(input, files))
			files.updateMessage(id, support.id, (row) => {
				row.content.parts = [{ type: "text", text: "Changed before publication" }]
			})
			await expect(async () => save(args)).rejects.toThrow(/Context differs/)
			files.updateMessage(id, support.id, (row) => {
				row.content.parts = [{ type: "text", text: "We attended a library workshop. Her name is Mary." }]
			})
			const receipt = await save(args)
			const content = readFileSync(receipt.path, "utf8"),
				body = content.split("\n---\n")[1]
			expect(standaloneMemory(body)?.text).toBe(args.metadata.memory)
			expect(body.indexOf("## Memory")).toBeLessThan(body.indexOf("## Original accounts"))
			expect(body).toContain(args.accounts[0].text)
			expect(body).toContain("## Context references")
			expect(body).not.toMatch(/Hidden speculation|Did you plan|Her name is Mary/)
			files.delete(id)
			expect((await save(args)).replayed).toBe(true)
			await expect(async () => save({ ...args, capture_id: randomUUID() })).rejects.toThrow(/not found/)
			await expect(async () =>
				save({ ...args, metadata: { ...args.metadata, memory: "Different memory" } }),
			).rejects.toThrow(/different/)
		},
	)
	it("keeps a correction and uncertainty in caller content without adopting an assistant assumption", () => {
		const memory =
			"John recalls a trip with Mary, perhaps in summer 2014. He corrected Clara: it was a school trip, not a business trip. He is unsure whether John joined."
		const saved = saveMemory({
			capture_id: randomUUID(),
			accounts: [
				{
					text: "Όχι επαγγελματικό ταξίδι, σχολική εκδρομή. Ίσως το καλοκαίρι του 2014. Δεν θυμάμαι αν ήρθε η Τζον.",
				},
			],
			metadata: { title: "An uncertain school trip", memory, event_date: { description: "Perhaps summer 2014" } },
		})
		expect(standaloneMemory(readFileSync(saved.path, "utf8").split("\n---\n")[1])?.text).toBe(memory)
		// Storage must preserve supplied meaning; it cannot judge semantic grounding or rewrite it.
		expect(standaloneMemory("## Memory\n\nA heading in an old original account")).toBeUndefined()
	})
})
