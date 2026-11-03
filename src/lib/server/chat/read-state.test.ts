import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { normalizeContent, textContent } from "@clara/shared"
import { FileChatStore } from "./file-store"
import { serializeMarkdownChat, type FileChatMessage, type FileChatMetadata } from "./markdown"
import { acknowledgeReplies, pendingReadTokens, publicReplyToken } from "./read-state"

const directories: string[] = []
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
	vi.restoreAllMocks()
})
const metadata = (): FileChatMetadata => ({
	format: 2,
	id: "chat",
	name: "Chat",
	name_source: "manual",
	created_at: 1,
	updated_at: 1,
	agent_id: null,
	archived_at: null,
	meta: {},
})
function fixture(existing = false) {
	const directory = mkdtempSync(join(tmpdir(), "clara-read-state-"))
	directories.push(directory)
	if (existing)
		writeFileSync(
			join(directory, "chat.md"),
			serializeMarkdownChat({ metadata: metadata(), messages: [message(1, "Old reply")] }),
		)
	const files = new FileChatStore(directory, "reader")
	if (!existing) files.create(metadata())
	return files
}
function message(id: number, text: string): FileChatMessage {
	return {
		id,
		session_id: "chat",
		role: "assistant",
		content: textContent(text),
		created_at: id,
		state: "final",
		finalized_at: id,
	}
}
function pending(files: FileChatStore) {
	return pendingReadTokens(files.directory, "chat")
}
function acknowledge(files: FileChatStore, ...rows: FileChatMessage[]) {
	return acknowledgeReplies(
		files.directory,
		"chat",
		files.messages("chat"),
		rows.map((row) => ({ id: row.id, token: publicReplyToken(row)! })),
		files.userId,
	)
}

describe("chat read state", () => {
	it("starts existing history as read and tracks new public replies without a migration", () => {
		const files = fixture(true)
		expect(pending(files)).toEqual({})
		files.appendMessage("chat", "user", "Next question")
		expect(pending(files)).toEqual({})
		const fresh = files.appendMessage("chat", "assistant", "New answer")!
		expect(pending(files)).toEqual({ [fresh.id]: publicReplyToken(fresh) })
	})
	it("does not flag streaming output until it is finalized", () => {
		const files = fixture()
		const reply = files.appendMessage("chat", "assistant", "<think>Thinking</think>Part", { state: "streaming" })!
		expect(pending(files)).toEqual({})
		files.updateMessage("chat", reply.id, (row) => {
			row.content = textContent("<think>More</think>Partial reply")
		})
		expect(pending(files)).toEqual({})
		const final = files.updateMessage("chat", reply.id, (row) => {
			row.state = "final"
			row.finalized_at = 10
		})!
		expect(pending(files)).toEqual({ [reply.id]: publicReplyToken(final) })
	})
	it("persists reads across instances without changing message content or conversation timestamps", () => {
		const files = fixture()
		const reply = files.appendMessage("chat", "assistant", "Answer")!
		const archive = readFileSync(files.path("chat"), "utf8")
		const before = files.session("chat")!.updated_at
		expect(acknowledge(files, reply)).toEqual([{ id: reply.id, token: publicReplyToken(reply) }])
		expect(files.messages("chat")).toEqual([reply])
		expect(readFileSync(files.path("chat"), "utf8")).not.toBe(archive)
		expect(files.session("chat")!.updated_at).toBe(before)
		expect(pending(new FileChatStore(files.directory, "reader"))).toEqual({})
	})
	it("ignores user messages, reasoning, and tool activity, including reasoning spanning text parts", () => {
		const files = fixture()
		files.appendMessage("chat", "user", "Question")
		files.appendMessage("chat", "assistant", {
			parts: [
				{ type: "text", text: "<think>Still " },
				{ type: "text", text: "thinking</think>" },
			],
		})
		files.appendMessage("chat", "assistant", {
			parts: [
				{ type: "tool_call", id: "t", name: "read_file", args: {} },
				{ type: "tool_result", id: "t", name: "read_file", result: "Done" },
			],
		})
		const literal = files.appendMessage("chat", "assistant", "[calling tools: read_file]")!
		expect(pending(files)).toEqual({ [literal.id]: publicReplyToken(literal) })
		expect(publicReplyToken(message(20, "```html\n<think>literal code</think>\n```"))).not.toBeNull()
	})
	it("leaves offscreen replies unread when another reply is acknowledged", () => {
		const files = fixture()
		const first = files.appendMessage("chat", "assistant", "First unseen reply")!
		const second = files.appendMessage("chat", "assistant", "Second unseen reply")!
		acknowledge(files, second)
		expect(pending(files)).toEqual({ [first.id]: publicReplyToken(first) })
		acknowledge(files, first)
		expect(pending(files)).toEqual({})
		expect(files.read("chat")?.state?.read).toMatchObject({
			throughId: second.id,
		})
	})
	it("rejects stale receipts and reflags a completed reply whose public output changes", () => {
		const files = fixture()
		const first = files.appendMessage("chat", "assistant", "First version")!
		acknowledge(files, first)
		const updated = files.updateMessage("chat", first.id, (row) => {
			row.content = textContent("New version")
		})!
		expect(acknowledge(files, first)).toEqual([])
		expect(pending(files)).toEqual({ [first.id]: publicReplyToken(updated) })
		acknowledge(files, updated)
		expect(pending(files)).toEqual({})
	})
	it("tracks delayed media and does not reflag a reasoning-only edit", () => {
		const files = fixture()
		const initial = files.appendMessage("chat", "assistant", "<think>old</think>Public answer")!
		acknowledge(files, initial)
		files.updateMessage("chat", initial.id, (row) => {
			row.content = textContent("<think>corrected reasoning</think>Public answer")
		})
		expect(pending(files)).toEqual({})
		const media = files.updateMessage("chat", initial.id, (row) => {
			row.content = normalizeContent({
				parts: [
					...row.content.parts,
					{ type: "image", assetId: "image", filename: "image.png", mimeType: "image/png" },
				],
			})
		})!
		expect(pending(files)).toEqual({ [initial.id]: publicReplyToken(media) })
	})
	it("prunes deleted replies and removes the cursor when a conversation is deleted", () => {
		const files = fixture()
		const reply = files.appendMessage("chat", "assistant", "Answer")!
		files.deleteMessage("chat", reply.id)
		expect(pending(files)).toEqual({})
		files.delete("chat")
		expect(existsSync(join(files.directory, ".read-state/chat.json"))).toBe(false)
	})
	it("keeps users independent even when conversation IDs and reply contents match", () => {
		const first = fixture(),
			second = fixture()
		const a = first.appendMessage("chat", "assistant", "Answer")!,
			b = second.appendMessage("chat", "assistant", "Answer")!
		acknowledge(first, a)
		expect(pending(first)).toEqual({})
		expect(pending(second)).toEqual({ [b.id]: publicReplyToken(b) })
	})
	it("preserves damaged receipt records and still saves conversation output", () => {
		const files = fixture()
		files.appendMessage("chat", "assistant", "First")
		files.update("chat", (chat) => {
			;(chat.state ??= {}).read = { version: 99 }
		})
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		expect(() => files.appendMessage("chat", "assistant", "Saved despite receipt damage")).not.toThrow()
		expect(files.messages("chat").at(-1)?.content).toEqual(textContent("Saved despite receipt damage"))
		expect(() => pending(files)).toThrow("Invalid chat read state")
		expect(files.read("chat")?.state?.read).toEqual({ version: 99 })
	})
})

it("preserves public reply tokens captured from the actual TS predecessor", () => {
	const fixture = JSON.parse(
		readFileSync("packages/conversations/testdata/chat-reply-token-predecessor.json", "utf8"),
	) as { cases: { message: FileChatMessage; token: string | null }[] }
	expect(fixture.cases).toHaveLength(17)
	for (const row of fixture.cases) expect(publicReplyToken(row.message), JSON.stringify(row.message)).toBe(row.token)
})
