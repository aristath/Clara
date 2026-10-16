import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { chatStore } from "../chat/file-store"
import { runWithUserContext } from "../core/users"
import { resolveContextSources, validateContextSources, verifyContextSources } from "./source-context"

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
})
