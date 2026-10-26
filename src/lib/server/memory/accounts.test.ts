import { describe, expect, it } from "vitest"
import { chatStore } from "../chat/file-store.ts"
import { runWithUserContext } from "../core/users.ts"
import { prepareAccounts, validateAccounts, verifyAccounts } from "./accounts.ts"
import { randomUUID } from "node:crypto"

export function createSourceChat() {
	const files = chatStore()
	const id = randomUUID()
	files.create({
		format: 2,
		id,
		name: "Memory conversation",
		name_source: "manual",
		created_at: 1000,
		updated_at: 1000,
		agent_id: null,
		archived_at: null,
		meta: {},
	})
	return { files, id }
}

describe("legacy original accounts", () => {
	it("preserves supplied text including whitespace, CRLF, Unicode and literal path shorthand", () => {
		const account = "  Ελένη 🐈\r\nI wrote ~/notes and @/memories.\n\n"
		expect(prepareAccounts({ account })).toEqual([{ text: account }])
	})
	it("extracts only selected final user text parts, in requested order", () => {
		const { files, id } = createSourceChat()
		const first = files.appendMessage(id, "user", {
			parts: [
				{ type: "text", text: "  A memory with Dimitra.\r\n" },
				{
					type: "external_context",
					source: "test",
					label: "Fetched context",
					text: "Not the user's testimony",
				},
				{ type: "text", text: "I might be wrong about the year.\n" },
			],
		})!
		files.appendMessage(id, "assistant", "<think>Assistant guesses</think> Assistant retelling")
		files.appendMessage(id, "user", "Unrelated work discussion")
		const last = files.appendMessage(id, "user", "Perhaps Eleni was there too.")!
		const accounts = prepareAccounts(
			{
				sources: [
					{ session_id: id, message_id: last.id },
					{ session_id: id, message_id: first.id },
				],
			},
			files,
		)
		expect(accounts.map(({ text }) => text)).toEqual([
			"Perhaps Eleni was there too.",
			"  A memory with Dimitra.\r\n",
			"I might be wrong about the year.\n",
		])
		expect(accounts[1].source).toEqual({
			session_id: id,
			message_id: first.id,
			part: 0,
			recorded_at: new Date(first.created_at).toISOString(),
		})
		expect(accounts[2].source?.part).toBe(2)
		expect(() => verifyAccounts(accounts, files)).not.toThrow()
	})
	it("refuses assistant, missing, streaming, locked and other-user sources", () => {
		const { files, id } = createSourceChat()
		const user = files.appendMessage(id, "user", "A memory")!
		const assistant = files.appendMessage(id, "assistant", "A guess")!
		const streaming = files.appendMessage(id, "user", "Not final", { state: "streaming" })!
		for (const message of [assistant.id, streaming.id, 999999999])
			expect(() => prepareAccounts({ sources: [{ session_id: id, message_id: message }] }, files)).toThrow(
				/user message/,
			)
		expect(() =>
			runWithUserContext("another-person", () =>
				prepareAccounts({ sources: [{ session_id: id, message_id: user.id }] }, files),
			),
		).toThrow(/requesting user/)
		files.update(id, (chat) => {
			chat.metadata.meta = { privacy: { private: true } }
		})
		expect(() => prepareAccounts({ sources: [{ session_id: id, message_id: user.id }] }, files)).toThrow(/locked/)
	})
	it("refuses empty, duplicate and malformed selections and unsupported arguments", () => {
		for (const input of [
			{},
			{ account: " " },
			{ sources: [] },
			{ account: "x", sources: [] },
			{ account: "x", user_id: "other" },
			{ sources: [{ session_id: "a", message_id: "1" }] },
			{ sources: [{ session_id: "a", message_id: 1, role: "user" }] },
			{
				sources: [
					{ session_id: "a", message_id: 1 },
					{ session_id: "a", message_id: 1 },
				],
			},
		])
			expect(() => prepareAccounts(input)).toThrow()
	})
	it("refuses invented, reordered, incomplete or altered original accounts", () => {
		const { files, id } = createSourceChat()
		const message = files.appendMessage(id, "user", {
			parts: [
				{ type: "text", text: "My words" },
				{ type: "text", text: "More words" },
			],
		})!
		const accounts = prepareAccounts({ sources: [{ session_id: id, message_id: message.id }] }, files)
		expect(() => verifyAccounts([{ ...accounts[0], text: "LLM rewrite" }, accounts[1]], files)).toThrow(/differs/)
		expect(() => verifyAccounts(accounts.slice(0, 1), files)).toThrow(/differs/)
		expect(() => verifyAccounts([...accounts].reverse(), files)).toThrow(/differs/)
		expect(() => validateAccounts([{ text: "Mine" }, accounts[0]])).toThrow(/mix/)
		expect(() => validateAccounts([{ ...accounts[0], source: { ...accounts[0].source, part: -1 } }])).toThrow()
		expect(() =>
			validateAccounts([{ ...accounts[0], source: { ...accounts[0].source, recorded_at: "yesterday" } }]),
		).toThrow()
		files.updateMessage(id, message.id, (row) => {
			row.content.parts = [{ type: "text", text: "Corrected memory" }]
		})
		expect(() => verifyAccounts(accounts, files)).toThrow(/differs/)
	})
})

it("does not turn an internal opening thought's transport role into human testimony", () => {
	const { files, id } = createSourceChat()
	files.update(id, (chat) => {
		chat.metadata.meta = { system: { kind: "inner_thought", ownerUserId: "clara" } }
	})
	const opening = files.appendMessage(id, "user", "An opening thought from Clara, not the person.")!
	expect(() => prepareAccounts({ sources: [{ session_id: id, message_id: opening.id }] }, files)).toThrow(
		"not original user testimony",
	)
})
