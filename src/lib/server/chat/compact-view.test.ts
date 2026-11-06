import { compactViewFixture } from "./compact-view-test-support"
import * as nativeOwner from "../core/domain-client"
import { existsSync, readFileSync, statSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import {
	hasCompactableText,
	readCompactRecord,
	writeCompactRecord,
	compactSegments,
	compactionFingerprint,
	CONTEXT_SEGMENTS,
} from "./compact-view"
import { normalizeContent, resolveChatCompaction } from "@clara/shared"
import { compactMessage } from "./compaction"
import { FileChatStore } from "./file-store"
import { testChatFiles, fixtureSession, fixtureMessage } from "./file-test-support"
import { toPlanningWireMessages, toWireMessages, messageParamText } from "./messages"
import { readChatMessages } from "../tools/chat"
import { rollingContext } from "./rolling-context"

async function prepare(files: FileChatStore, id: number) {
	const message = files.messages("chat").find((m) => m.id === id)!
	const record = await compactMessage(
		message,
		{
			subconcious: () => Promise.resolve({ output: "Short.", finish_reason: "stop" }),
		},
		new AbortController().signal,
	)
	writeCompactRecord(files.directory, "chat", record)
	return record
}

describe("derived context view", () => {
	it("keeps short messages byte-identical across the window even with an older prepared summary", async () => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		const id = fixtureMessage(files, "chat", "user", "You doing OK?")
		const record = await prepare(files, id)
		writeCompactRecord(files.directory, "chat", {
			...record,
			segments: [{ type: "text", text: "Checking wellbeing." }],
			methods: ["subconcious"],
		})
		const rows = files.messages("chat")
		const recent = compactViewFixture(rows, files.directory, "chat", 12)[0]
		const older = compactViewFixture(rows, files.directory, "chat", 0)[0]
		expect(older).toEqual(recent)
		expect(await toWireMessages(older, { sessionId: "chat" })).toEqual(
			await toWireMessages(recent, { sessionId: "chat" }),
		)
	})
	it("does not add a compacted marker when visible text was retained, including stripped reasoning", async () => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		for (const visible of ["A short reply.", "An unchanged longer reply. ".repeat(20)]) {
			const id = fixtureMessage(files, "chat", "assistant", `<think>${"private ".repeat(100)}</think>${visible}`)
			const message = files.messages("chat").find((m) => m.id === id)!
			writeCompactRecord(
				files.directory,
				"chat",
				await compactMessage(
					message,
					{ subconcious: () => Promise.resolve({ output: visible, finish_reason: "stop" }) },
					new AbortController().signal,
				),
			)
			const rows = files.messages("chat")
			const recent = compactViewFixture(rows, files.directory, "chat", 12).at(-1)!
			const older = compactViewFixture(rows, files.directory, "chat", 0).at(-1)!
			const wire = await toWireMessages(older, { sessionId: "chat" })
			expect(wire).toEqual(await toWireMessages(recent, { sessionId: "chat" }))
			expect(JSON.stringify(wire)).not.toContain("compacted")
			expect(JSON.stringify(wire)).not.toContain("private")
		}
	})
	it("uses the configured window immediately, including zero, and ignores summaries from another model or prompt", async () => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		for (let i = 0; i < 3; i++) {
			const id = fixtureMessage(files, "chat", "user", "Original detail. ".repeat(30))
			await prepare(files, id)
		}
		const rows = files.messages("chat")
		const settings = resolveChatCompaction()
		const recipe = compactionFingerprint(settings)
		expect(compactViewFixture(rows, files.directory, "chat", 1, recipe).map((m) => m.content)).toEqual([
			"Short.",
			"Short.",
			rows[2].content,
		])
		expect(compactViewFixture(rows, files.directory, "chat", 0, recipe).every((m) => m.content === "Short.")).toBe(
			true,
		)
		expect(compactViewFixture(rows, files.directory, "chat", 20, recipe)).toEqual(rows)
		for (const changed of [
			{ ...settings, model: "other-model" },
			{ ...settings, prompt: "Other prompt" },
		])
			expect(compactViewFixture(rows, files.directory, "chat", 0, compactionFingerprint(changed))).toEqual(rows)
	})
	it("preserves the literal archive, UI rows, and source retrieval while switching only older transcript messages", async () => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		const source = "An original visible message with enough detail to shorten substantially. ".repeat(8)
		const first = fixtureMessage(files, "chat", "assistant", {
			parts: [
				{ type: "text", text: "<think>archived reasoning</think>" + source },
				{ type: "tool_call", id: "call1", name: "inspect", args: { important: "raw args" } },
				{ type: "tool_result", id: "call1", name: "inspect", result: "raw result" },
				{ type: "image", assetId: "image1", filename: "picture.png", mimeType: "image/png" },
			],
		})
		for (let i = 0; i < 10; i++) fixtureMessage(files, "chat", i % 2 ? "assistant" : "user", source)
		const rows = files.messages("chat")
		await prepare(files, first)
		const selected = compactViewFixture(rows, files.directory, "chat")
		expect(selected.slice(1)).toEqual(rows.slice(1))
		for (const wire of [
			toPlanningWireMessages(selected[0], { sessionId: "chat" }),
			await toWireMessages(selected[0], { sessionId: "chat" }),
		]) {
			const text = wire.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
			expect(text).toContain('"compacted":true')
			expect(text).not.toContain('"kind":"tool_call","name":"inspect","call_id":"call1"')
			expect(text).toContain('"kind":"tool_result","name":"inspect","call_id":"call1","status":"completed"')
			expect(text).toContain("image1")
			expect(text).not.toContain("raw result")
			expect(wire.filter((m) => m.role === "assistant")).toEqual([{ role: "assistant", content: "Short." }])
		}
		expect(files.messages("chat").map(({ compact: _compact, ...message }) => message)).toEqual(rows)
		const recalled = readChatMessages(
			{ message_ids: [first], include_archived: true },
			{ sessionId: "chat" },
			files,
		)
		expect(recalled.text).toContain(source.trim())
		expect(recalled.text).toContain("raw args")
		expect(recalled.text).toContain("archived reasoning")
		expect(statSync(files.path("chat")).mode & 0o777).toBe(0o600)
	})
	it("keeps recent wording and tool results available, compacts older results and survives restart", async () => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		const id = fixtureMessage(files, "chat", "user", "Long original message. ".repeat(20))
		for (let i = 0; i < 9; i++)
			fixtureMessage(files, "chat", "assistant", {
				parts: [
					{ type: "tool_call", id: `c${i}`, name: "inspect", args: {} },
					{ type: "tool_result", id: `c${i}`, name: "inspect", result: "result" },
				],
			})
		await prepare(files, id)
		const initial = compactViewFixture(files.messages("chat"), files.directory, "chat")
		expect(initial[0]).toEqual(files.messages("chat")[0])
		for (const message of initial.slice(1)) {
			const wire = await toWireMessages(message, { model: "default", sessionId: "chat" })
			expect(wire.every((m) => m.role === "system" && m.name === "clara_runtime")).toBe(true)
			expect(wire.map(messageParamText).join("\n")).toContain('"kind":"tool_result"')
			expect(wire.map(messageParamText).join("\n")).toContain('"result":"result"')
		}
		fixtureMessage(files, "chat", "user", "latest")
		const restarted = new FileChatStore(files.directory)
		expect(compactViewFixture(restarted.messages("chat"), files.directory, "chat")[0].content).toBe("Short.")
		const unavailable = compactViewFixture(restarted.messages("chat"), files.directory, "other")
		expect(unavailable[0]).toEqual(files.messages("chat")[0])
		expect(
			unavailable
				.slice(1, -1)
				.every((m) =>
					m[CONTEXT_SEGMENTS]?.some(
						(s) =>
							s.type === "marker" &&
							(JSON.parse(s.text) as { kind: string; result?: string }).result === "result",
					),
				),
		).toBe(true)
	})
	it("invalidates edits and deletes derived content with either individual or whole-chat deletion", async () => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		const id = fixtureMessage(files, "chat", "user", "original message ".repeat(12))
		await prepare(files, id)
		files.updateMessage("chat", id, (m) => {
			m.content.parts = [{ type: "text", text: "edited source" }]
		})
		expect(files.read("chat")?.messages.find((message) => message.id === id)?.compact).toBeUndefined()
		await prepare(files, id)
		files.deleteMessage("chat", id)
		expect(files.read("chat")?.messages.find((message) => message.id === id)?.compact).toBeUndefined()
		const next = fixtureMessage(files, "chat", "user", "new message ".repeat(12))
		await prepare(files, next)
		files.delete("chat")
		expect(files.read("chat")).toBeNull()
		expect(existsSync(files.path("chat"))).toBe(false)
	})
	it("treats damaged and stale copies as unavailable and permits safe context budget eviction", async () => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		const id = fixtureMessage(files, "chat", "user", "source ".repeat(100))
		await prepare(files, id)
		files.update("chat", (chat) => {
			chat.messages[0].compact!.source = "stale"
		})
		expect(readCompactRecord(files.directory, "chat", files.messages("chat")[0])).toBeNull()
		const old = { role: "user" as const, content: "[COMPACTED]\n" + "old ".repeat(200) }
		const latest = { role: "user" as const, content: "Current request" }
		const selected = rollingContext([{ role: "system", content: "Instructions" }, old, latest], { tokenLimit: 300 })
		expect(selected.omittedMessages).toBe(1)
		expect(selected.messages).toContainEqual(latest)
	})
	it("keeps user examples literal and strips legacy assistant traces with position markers", () => {
		const text =
			"Before<!-- clara-tool-trace:start -->\nTool call: `search`\nsecret<!-- clara-tool-trace:end -->After"
		expect(compactSegments({ role: "user", content: text })).toEqual([{ type: "text", text }])
		expect(compactSegments({ role: "assistant", content: text })).toEqual([
			{ type: "text", text: "Before" },
			{ type: "marker", text: JSON.stringify({ kind: "tool_call", name: "search", omitted: true }) },
			{ type: "text", text: "After" },
		])
	})
})

it("retains recent results while compacting older payloads without losing media or source retrieval", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const id = fixtureMessage(files, "chat", "assistant", {
		version: 2,
		parts: [
			{ type: "text", text: "<think>PRIVATE_REASONING</think>Keep every visible word here." },
			{ type: "tool_call", name: "inspect", id: "private-call", args: { value: "PRIVATE_ARGUMENTS" } },
			{ type: "tool_result", name: "inspect", id: "private-call", result: "PRIVATE_RESULT" },
			{
				type: "text",
				text: "After the tool.<!-- clara-tool-trace:start -->Tool result: `legacy` PRIVATE_LEGACY<!-- clara-tool-trace:end -->Done.",
			},
			{ type: "image", assetId: "picture", filename: "picture.png", mimeType: "image/png" },
		],
	})
	const original = readFileSync(files.path("chat"), "utf8")
	const rows = files.messages("chat")
	for (const window of [0, 10]) {
		const projected = compactViewFixture(rows, files.directory, "chat", window)[0]
		const text = JSON.stringify(projected[CONTEXT_SEGMENTS])
		for (const value of ["PRIVATE_REASONING", "PRIVATE_ARGUMENTS", "PRIVATE_LEGACY"])
			expect(text).not.toContain(value)
		if (window === 0) expect(text).not.toContain("PRIVATE_RESULT")
		else expect(text).toContain("PRIVATE_RESULT")
		for (const value of ["Keep every visible word here.", "After the tool.", "Done.", "tool_result", "legacy"])
			expect(text).toContain(value)
		expect(normalizeContent(projected.content).parts.find((part) => part.type === "image")).toMatchObject({
			type: "image",
			assetId: "picture",
			filename: "picture.png",
			mimeType: "image/png",
		})
		for (const wire of [
			toPlanningWireMessages(projected, { sessionId: "chat" }),
			await toWireMessages(projected, { sessionId: "chat" }),
		]) {
			if (window === 0) expect(wire.map(messageParamText).join("\n")).toContain('"compacted":true')
			else expect(wire.map(messageParamText).join("\n")).not.toContain('"compacted":true')
			expect(wire.map(messageParamText).join("\n")).toContain(`"message_id":${id}`)
			expect(wire.some((m) => m.role === "tool" || "tool_calls" in m)).toBe(false)
		}
	}
	expect(readFileSync(files.path("chat"), "utf8")).toBe(original)
	const recalled = readChatMessages({ message_ids: [id], include_archived: true }, { sessionId: "chat" }, files)
	expect(recalled.text).toContain("PRIVATE_ARGUMENTS")
	expect(recalled.text).toContain("PRIVATE_RESULT")
})

it("projects recorded audio speech once and keeps media bookkeeping outside assistant words", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "assistant", {
		parts: [
			{ type: "text", text: "Here you are." },
			{
				type: "audio",
				assetId: "audio",
				filename: "voice.wav",
				mimeType: "audio/wav",
				transcript: "Unique spoken passage.",
			},
			{ type: "video", assetId: "video", filename: "clip.mp4", mimeType: "video/mp4" },
		],
	})
	const message = files.messages("chat")[0]
	writeCompactRecord(
		files.directory,
		"chat",
		await compactMessage(
			message,
			{
				subconcious: () =>
					Promise.resolve({ output: "too long to be accepted as a shorter summary", finish_reason: "stop" }),
			},
			new AbortController().signal,
		),
	)
	for (const source of [
		message,
		compactViewFixture([message], files.directory, "chat", 10)[0],
		compactViewFixture([message], files.directory, "chat", 0)[0],
	]) {
		for (const wire of [
			toPlanningWireMessages(source, { sessionId: "chat" }),
			await toWireMessages(source, { sessionId: "chat" }),
		]) {
			const text = wire.map(messageParamText).join("\n")
			expect(text.split("Unique spoken passage.")).toHaveLength(2)
			expect(
				wire
					.filter((m) => m.role === "assistant")
					.map(messageParamText)
					.join("\n"),
			).not.toMatch(/Audio:|Generated video:/)
			expect(text).toContain("voice.wav")
			expect(text).toContain("clip.mp4")
		}
	}
})

it("retains original messages when word boundaries are unavailable and retries after repair", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "A long original thought. ".repeat(80))
	const messages = files.messages("chat")
	const original = nativeOwner.domainQuery
	const failed = vi.spyOn(nativeOwner, "domainQuery").mockImplementation((request) => {
		if (request.domain === "chat-context" && request.op === "word-counts")
			throw new Error("Context word boundaries unavailable")
		return original(request)
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		expect(hasCompactableText([{ type: "text", text: "Original ".repeat(80) }])).toBe(false)
	} finally {
		failed.mockRestore()
		warning.mockRestore()
	}
	expect(hasCompactableText([{ type: "text", text: "Original ".repeat(80) }])).toBe(true)
	expect(files.messages("chat")).toEqual(messages)
})
