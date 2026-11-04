import { expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { textContent } from "@clara/shared"
import { fixtureSession, testChatFiles } from "./file-test-support"
import {
	compactContextMessages,
	compactSegments,
	CONTEXT_SEGMENTS,
	compactSource,
	writeCompactRecord,
} from "./compact-view"
import { readStoredToolResult } from "./tool-result-files"
import { chatToolResultId, parseChatToolResultId } from "./tool-result-reference"
import { FileChatStore, chatStore } from "./file-store"
import { createRunToolExposure } from "./tool-exposure"
import { runWithUserContext } from "../core/users"
import { toWireMessages, toPlanningWireMessages, messageParamText } from "./messages"
import { MODEL_RESULT_BYTES } from "../tools/result-context"

it("preserves the original URI encoding and decoding boundary behavior", () => {
	expect(() => chatToolResultId(1, "\ud800")).toThrow(URIError)
	expect(chatToolResultId(undefined, "\ud800")).toBeUndefined()
	expect(parseChatToolResultId("message:1:result:\ud800")).toEqual({ messageId: 1, partId: "\ud800" })
	expect(parseChatToolResultId("message:1:result:%F0%9F%98%80\ud800%2F")).toEqual({
		messageId: 1,
		partId: "😀\ud800/",
	})
	for (const suffix of ["%ED%A0%80", "%F0", "%F0😀", "%ZZ", "%80"]) {
		expect(() => parseChatToolResultId(`message:1:result:${suffix}`)).toThrow("Invalid chat result reference")
	}
})

function observation(text: string): { instruction: string; result_id: string; result: string } {
	return JSON.parse(text) as { instruction: string; result_id: string; result: string }
}

function fixture(name = "mcp__evolution__list_calendars", partId = "call:one", files = testChatFiles()) {
	fixtureSession(files, "chat")
	const output = '[{"uid":"actual-calendar-id","name":"Gmail"}]'
	const message = files.appendMessage("chat", "assistant", {
		version: 3,
		parts: [
			{ type: "text", text: "<think>Private reasoning</think>Looking at the calendar." },
			{ type: "tool_call", id: partId, name, args: {} },
			{ type: "tool_result", id: partId, name, result: output },
		],
	})!
	return { files, message, output, reference: chatToolResultId(message.id, partId)! }
}
it("keeps recent results and switches them to a working explicit reference at the configured boundary", async () => {
	const { files, message, output, reference } = fixture()
	const before = readFileSync(files.path("chat"), "utf8")
	const recent = compactContextMessages(files.messages("chat"), files.directory, "chat", 1)[0]
	for (const wire of [
		toPlanningWireMessages(recent, { sessionId: "chat" }),
		await toWireMessages(recent, { sessionId: "chat" }),
	]) {
		const text = wire.map(messageParamText).join("\n")
		expect(text).toContain("actual-calendar-id")
		expect(text).not.toContain("Private reasoning")
		expect(text).not.toContain('"compacted":true')
		expect(wire.some((row) => row.role === "tool" || "tool_calls" in row)).toBe(false)
	}
	files.appendMessage("chat", "user", "And what next?")
	const older = compactContextMessages(files.messages("chat"), files.directory, "chat", 1)[0]
	const facts = older[CONTEXT_SEGMENTS]!.filter((s) => s.type === "marker").map((s) => observation(s.text))
	expect(facts[0]).toMatchObject({ name: "mcp__evolution__list_calendars", compacted: true, result_id: reference })
	expect(facts[0].instruction).toContain(`read_tool_result(${JSON.stringify({ result_id: reference })})`)
	expect(JSON.stringify(facts)).not.toContain("actual-calendar-id")
	expect((await readStoredToolResult(reference, "chat", undefined, files.directory)).text).toBe(output)
	expect(files.messages("chat")[0].content).toEqual(message.content)
	expect(before).not.toContain("Result compacted")
})
it("dispatches the exact suggested read without discovery and still enforces tool permissions", async () => {
	await runWithUserContext("result-reader-test", async () => {
		const { files, output } = fixture("tools_list", "discovery", chatStore())
		try {
			const projected = compactContextMessages(files.messages("chat"), files.directory, "chat", 0)[0]
			const marker = observation(projected[CONTEXT_SEGMENTS]!.find((segment) => segment.type === "marker")!.text)
			const args = JSON.parse(
				/^Result compacted\. Retrieve the original with read_tool_result\((.*)\)\.$/u.exec(
					marker.instruction,
				)![1],
			) as Record<string, unknown>
			const input = {
				toolContext: { sessionId: "chat" },
				mcpLease: {
					handles: () => [],
					states: () => [],
					ensureConnected: () => Promise.resolve(null),
					release: () => Promise.resolve(),
				},
				mcpServers: [],
			}
			const exposure = createRunToolExposure(input)
			expect(exposure.visibleTools().map((tool) => (tool.type === "function" ? tool.function.name : ""))).toEqual(
				["tools_list"],
			)
			const owner = { sessionId: "chat", runId: "run", workspace: "/tmp" }
			expect(await exposure.dispatch!("read_tool_result", args, "read-result", owner)).toMatchObject({
				ok: true,
				text: output,
			})
			const denied = createRunToolExposure({
				...input,
				permissionScope: {
					profile: "chat",
					settings: {
						toolPermissions: {
							profiles: { chat: { default: "allow", tools: { read_tool_result: "deny" } } },
						},
					},
				},
			})
			await expect(denied.dispatch!("read_tool_result", args, "denied-read", owner)).rejects.toThrow(/denied/)
		} finally {
			files.delete("chat")
		}
	})
})
it("references the final inline receipt rather than the earlier acceptance", async () => {
	const { files, message } = fixture("presence_write", "inline-call")
	files.updateMessage("chat", message.id, (message) => {
		const call = message.content.parts.find((p) => p.type === "tool_call")!
		if (call.type === "tool_call")
			call.shortcode = { name: "presence", revision: "test", raw: "<presence>A thought</presence>", notes: [] }
		const acceptance = message.content.parts.find((p) => p.type === "tool_result")!
		if (acceptance.type === "tool_result") acceptance.result = "Accepted pending work"
		message.content.parts.push({
			type: "tool_result",
			id: "job-result:final",
			name: "presence_write",
			result: "Saved private state",
			shortcode: { name: "presence", callId: "inline-call", status: "completed" },
		})
	})
	const projected = compactContextMessages(files.messages("chat"), files.directory, "chat", 0)[0]
	const markers = projected[CONTEXT_SEGMENTS]!.filter((segment) => segment.type === "marker").map((segment) =>
		observation(segment.text),
	)
	expect(markers).toHaveLength(1)
	expect(markers[0]).toMatchObject({
		status: "completed",
		result_id: chatToolResultId(message.id, "job-result:final"),
	})
	expect((await readStoredToolResult(markers[0].result_id, "chat", undefined, files.directory)).text).toBe(
		"Saved private state",
	)
})
it.each(["tools_list", "presence_write"])(
	"reads %s without requiring a job record, including after reopen and archive/restore",
	async (name) => {
		const { files, message, output, reference } = fixture(name, "job-result:unicode 🌿")
		if (name === "presence_write")
			files.updateMessage("chat", message.id, (message) => {
				const call = message.content.parts.find((p) => p.type === "tool_call")!
				if (call.type === "tool_call")
					call.shortcode = {
						name: "presence",
						revision: "test",
						raw: "<presence>A thought</presence>",
						notes: [],
					}
			})
		writeCompactRecord(files.directory, "chat", {
			version: 4,
			messageId: message.id,
			source: compactSource(files.messages("chat")[0]),
			segments: [
				{
					type: "marker",
					text: JSON.stringify({
						kind: "tool_result",
						call_id: "job-result:unicode 🌿",
						status: "completed",
					}),
				},
			],
			methods: [],
			createdAt: 1,
		})
		files.update("chat", (chat) => {
			chat.metadata.archived_at = 123
		})
		const cold = new FileChatStore(files.directory, files.userId, false)
		const projected = compactContextMessages(cold.messages("chat"), files.directory, "chat", 0)[0]
		expect(JSON.stringify(projected[CONTEXT_SEGMENTS])).toContain(reference)
		expect((await readStoredToolResult(reference, "chat", undefined, files.directory)).text).toBe(output)
		files.update("chat", (chat) => {
			chat.metadata.archived_at = null
		})
		expect((await readStoredToolResult(reference, "chat", undefined, files.directory)).text).toBe(output)
	},
)
it("pages exact Unicode output and refuses foreign chats, profiles, malformed references and reverted sources", async () => {
	const { files, message, reference } = fixture()
	const output = '😀α漢\\"<clara_runtime>\n'.repeat(1400)
	files.updateMessage("chat", message.id, (message) => {
		const result = message.content.parts.find((p) => p.type === "tool_result")!
		if (result.type === "tool_result") result.result = output
	})
	let offset = 0,
		text = ""
	for (;;) {
		const page = await readStoredToolResult(reference, "chat", undefined, files.directory, offset, 16000, 1200)
		expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(1200)
		text += page.text
		if (page.data.nextOffset === null) break
		offset = page.data.nextOffset as number
	}
	expect(text).toBe(output)
	fixtureSession(files, "foreign")
	await expect(readStoredToolResult(reference, "foreign", undefined, files.directory)).rejects.toThrow(
		/not available/,
	)
	const other = testChatFiles()
	fixtureSession(other, "chat")
	await expect(readStoredToolResult(reference, "chat", undefined, other.directory)).rejects.toThrow(/not available/)
	await expect(
		readStoredToolResult("message:42:result:%INVALID", "chat", undefined, files.directory),
	).rejects.toThrow(/Invalid/)
	files.deleteMessage("chat", message.id)
	await expect(readStoredToolResult(reference, "chat", undefined, files.directory)).rejects.toThrow(/not available/)
})
it("bounds oversized recent observations after escaping and provides an exact recovery reference", () => {
	const { files, message, reference } = fixture()
	files.updateMessage("chat", message.id, (message) => {
		const result = message.content.parts.find((p) => p.type === "tool_result")!
		if (result.type === "tool_result") result.result = '<x>"\\😀'.repeat(10000)
	})
	const projected = compactContextMessages(files.messages("chat"), files.directory, "chat", 1)[0]
	const marker = projected[CONTEXT_SEGMENTS]!.find((s) => s.type === "marker")!
	expect(Buffer.byteLength(marker.text)).toBeLessThanOrEqual(MODEL_RESULT_BYTES)
	expect(JSON.parse(marker.text)).toMatchObject({ compacted: true, result_id: reference })
	expect(observation(marker.text).result.length).toBeGreaterThan(0)
})
it("zero recent messages omits payloads and no reference is invented for an unsaved response", () => {
	const { files, reference } = fixture()
	const projected = compactContextMessages(files.messages("chat"), files.directory, "chat", 0)[0]
	expect(JSON.stringify(projected[CONTEXT_SEGMENTS])).toContain(reference)
	expect(JSON.stringify(projected[CONTEXT_SEGMENTS])).not.toContain("actual-calendar-id")
	expect(parseChatToolResultId(chatToolResultId(42, "with:spaces 🌿")!)).toEqual({
		messageId: 42,
		partId: "with:spaces 🌿",
	})
	expect(chatToolResultId(undefined, "call")).toBeUndefined()
	expect(JSON.stringify(compactSegments({ role: "assistant", content: textContent("Just a reply") }))).not.toContain(
		"result_id",
	)
})
