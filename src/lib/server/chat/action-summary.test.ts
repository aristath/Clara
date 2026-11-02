import { expect, it } from "vitest"
import type { MessagePart, ToolCallPart, ToolResultPart } from "@clara/shared"
import {
	compactSegments,
	compactContextMessages,
	CONTEXT_SEGMENTS,
	writeCompactRecord,
	compactSource,
	readCompactRecord,
} from "./compact-view"
import { fixtureMessage, fixtureSession, testChatFiles } from "./file-test-support"
import { readFileSync } from "node:fs"

const call = (id: string, name: string, args: Record<string, unknown>): ToolCallPart => ({
	type: "tool_call",
	id,
	name,
	args,
})
const result = (id: string, name: string, text: string, isError = false): ToolResultPart => ({
	type: "tool_result",
	id,
	name,
	result: text,
	isError,
})
const markers = (parts: MessagePart[]) =>
	compactSegments({ role: "assistant", content: { parts } })
		.filter((segment) => segment.type === "marker")
		.map((segment) => JSON.parse(segment.text) as Record<string, unknown>)

it("keeps the exact memory reference across compaction without depending on nearby shortened text", () => {
	const saved = call("save", "memory_create", { action: "create" })
	saved.shortcode = {
		name: "remember",
		revision: "v1",
		raw: "<remember>Her blue shirt feels like home.</remember>",
		notes: [],
		visible: true,
	}
	const facts = markers([
		{ type: "text", text: "A blue shirt." },
		saved,
		result("save", "memory_create", 'Memory saved.\n[data]\n{"id":"memory-blue"}'),
	])
	expect(facts).toEqual([
		expect.objectContaining({
			kind: "inline_action_result",
			name: "remember",
			status: "completed",
			content_ref: "save",
			refs: { id: "memory-blue" },
		}),
	])
	expect(JSON.stringify(facts)).not.toContain("adjacent")
})

it("does not turn a claim or a successful inner thought into proof of a memory save", () => {
	expect(markers([{ type: "text", text: "I saved your memory." }])).toEqual([])
	const thought = call("thought", "inner_thought_start", {})
	thought.shortcode = {
		name: "inner-thought",
		revision: "v1",
		raw: "<inner-thought>Think about a memory.</inner-thought>",
		notes: [],
	}
	expect(
		markers([
			thought,
			result("thought", "inner_thought_start", "Thought started."),
			{ type: "text", text: "Memory saved." },
		]),
	).toMatchObject([{ name: "inner-thought", status: "completed" }])
	const wrong = markers([
		call("wrong", "memory_save", { text: "shirt" }),
		result("wrong", "memory_save", "Error: Unknown or unavailable tool memory_save", true),
	])
	expect(wrong).toMatchObject([{ name: "memory_save", status: "failed" }])
})

it("uses the terminal background result once instead of retaining an obsolete pending receipt", () => {
	const image = call("image", "run_playbook", {})
	image.shortcode = { name: "image", revision: "v1", raw: "<image>A garden</image>", notes: [] }
	const pending = result("image", "run_playbook", 'Accepted.\n[data]\n{"job_id":"job1","status":"pending"}')
	pending.shortcode = { name: "image", callId: "image", status: "pending", jobId: "job1" }
	const completed = result("job-result:job1", "run_playbook", 'Ready.\n[data]\n{"asset_id":"garden"}')
	completed.shortcode = { name: "image", callId: "image", status: "completed", jobId: "job1" }
	expect(markers([image, pending, completed])).toEqual([
		expect.objectContaining({ kind: "inline_action_result", status: "completed", refs: { asset_id: "garden" } }),
	])
})

it("refreshes old operational markers from source, preserving existing text summaries and the canonical archive", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const id = fixtureMessage(files, "chat", "assistant", {
		parts: [
			{ type: "text", text: "Original long words." },
			call("c", "inspect", { path: "a" }),
			result("c", "inspect", 'Saved.\n[data]\n{"path":"a"}'),
		],
	})
	const message = files.messages("chat")[0]
	const _archive = readFileSync(files.path("chat"), "utf8")
	writeCompactRecord(files.directory, "chat", {
		version: 4,
		source: compactSource(message),
		messageId: id,
		createdAt: 1,
		methods: ["model"],
		segments: [
			{ type: "text", text: "Existing summary." },
			{ type: "marker", text: JSON.stringify({ kind: "reasoning", omitted: true }) },
			{ type: "marker", text: JSON.stringify({ kind: "tool_call", call_id: "c" }) },
			{ type: "marker", text: JSON.stringify({ kind: "tool_result", call_id: "c", status: "completed" }) },
		],
	})
	const record = readCompactRecord(files.directory, "chat", message)!
	expect(record.segments).toEqual([
		{ type: "text", text: "Existing summary." },
		{ type: "marker", text: expect.stringContaining('"refs":{"path":"a"}') as unknown },
	])
	expect(files.messages("chat")[0].content).toEqual(message.content)
})

it("removes only old proven repaired rejections while retaining recent, uncertain, and unresolved outcomes", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "Find the blue shirt memory")
	const failed = fixtureMessage(files, "chat", "assistant", {
		parts: [
			call("bad", "memory_list", { query: "blue shirt" }),
			result("bad", "memory_list", "Error: Unknown or unavailable tool memory_list", true),
		],
	})
	const unknown = result("uncertain", "memory_create", "Unknown outcome: storage disconnected", true)
	unknown.shortcode = { name: "remember", callId: "uncertain", status: "unknown" }
	fixtureMessage(files, "chat", "assistant", {
		parts: [call("uncertain", "memory_create", { action: "create", record: { body: "blue shirt" } }), unknown],
	})
	fixtureMessage(files, "chat", "assistant", {
		parts: [
			call("good", "memory_list", { query: "blue shirt" }),
			result("good", "memory_list", "Found blue shirt."),
		],
	})
	fixtureMessage(files, "chat", "assistant", {
		parts: [
			call("unfixed", "memory_list", { query: "other" }),
			result("unfixed", "memory_list", "Error: Unknown or unavailable tool memory_list", true),
		],
	})
	const rows = files.messages("chat")
	const archive = readFileSync(files.path("chat"), "utf8")
	const text = JSON.stringify(
		compactContextMessages(rows, files.directory, "chat", 0).flatMap((message) => message[CONTEXT_SEGMENTS] ?? []),
	)
	expect(text).not.toContain('\\"call_id\\":\\"bad\\"')
	expect(text).toContain('\\"call_id\\":\\"good\\"')
	expect(text).toContain("uncertain")
	expect(text).toContain("unfixed")
	const recent = compactContextMessages(rows, files.directory, "chat", 12).find((message) => message.id === failed)!
	expect(JSON.stringify(recent[CONTEXT_SEGMENTS])).toContain("Unknown or unavailable tool memory_list")
	expect(readFileSync(files.path("chat"), "utf8")).toBe(archive)
})
