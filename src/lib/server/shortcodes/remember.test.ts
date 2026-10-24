import { afterEach, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import recipeJson from "../../../../data/shortcodes/remember.json"
import { validateRecipe } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"
import { executeShortcode } from "./runtime"
import { createRunToolExposure } from "../chat/tool-exposure"
import { createPersistentChatRun, emitRunText, finishRun } from "../chat/run-state"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { memoryText } from "../memory/records"
import { originalAccounts } from "../memory/user-history"
import { MarkdownMemoryStore } from "../memory/markdown"
import { recallPendingMemories, loadRecollections } from "../memory/context"
import { callBuiltinTool } from "../tools/registry"
import { stopToolJobs } from "../tools/jobs/service"
import * as settingsModule from "../core/settings"
import { contentText } from "@clara/shared"
import { toWireMessages } from "../chat/messages"
import { compactSegments } from "../chat/compact-view"
import type { Settings } from "$lib/types/settings"

const recipe = validateRecipe("remember", recipeJson)
function parse(text: string, normal = true, chunks = [...text]) {
	let visible = ""
	const invocations: ShortcodeInvocation[] = []
	const p = new ShortcodeParser(
		[{ recipe, revision: "v1" }],
		(t) => (visible += t),
		(v) => invocations.push(v),
	)
	chunks.forEach((t) => p.push(t))
	p.finish(normal)
	return { visible, invocations }
}
afterEach(async () => {
	await stopToolJobs()
	vi.restoreAllMocks()
})
it("preserves inline prose and exact bodies, with independent visibility and forgiving defaults", () => {
	const text =
		'First <remember>John prefers books &amp; maps.</remember>\nThen <remember hidden="true">Mary recommended a book.</remember> thank you. <remember hidden="false">John borrowed the recommended book.</remember>'
	const expected = parse(text)
	expect(expected.visible).toBe(
		"First John prefers books &amp; maps.\nThen  thank you. John borrowed the recommended book.",
	)
	expect(expected.invocations.map((v) => v.content)).toEqual([
		"John prefers books & maps.",
		"Mary recommended a book.",
		"John borrowed the recommended book.",
	])
	for (let i = 0; i <= text.length; i++)
		expect(parse(text, true, [text.slice(0, i), text.slice(i)])).toEqual(expected)
	expect(parse('<remember hiden="yes">Private.</remember>').visible).toBe("")
	expect(parse('<remember hidden="invalid">Visible.</remember>').visible).toBe("Visible.")
	expect(() => validateRecipe("invalid", { ...recipe, name: "invalid", hide_content_prop: "missing" })).toThrow(
		"boolean property",
	)
})
it("never executes cancelled fragments or leaks their hidden bodies, and recovers only normal endings", () => {
	for (const text of [
		'Before <remember hidden="true">Private incomplete',
		'Before <remember hidden="true">Private incomplete</remember',
	]) {
		expect(parse(text, false)).toEqual({ visible: "Before ", invocations: [] })
		expect(parse(text).invocations).toHaveLength(1)
	}
	expect(parse('<remember hidden="true"', false).visible).toBe("")
	for (const text of [
		"`<remember>Example.</remember>`",
		"> <remember>Example.</remember>\n",
		'"<remember>Example.</remember>"',
		"```xml\n<remember>Example.</remember>\n```",
		"<think><remember>Reasoning.</remember></think>",
	])
		expect(parse(text).invocations).toEqual([])
})
it("saves through the dispatcher, preserves origin, replays safely and participates in semantic recall", async () => {
	const embedInputs: string[] = []
	const server = createServer((req, res) => {
		let raw = ""
		req.on("data", (c: Buffer) => {
			raw += c.toString()
		})
		req.on("end", () => {
			const b = JSON.parse(raw) as { input: string | string[] }
			const items = Array.isArray(b.input) ? b.input : [b.input]
			embedInputs.push(...items)
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify({ data: items.map((_, index) => ({ index, embedding: [1, 0] })) }))
		})
	})
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("No fixture port")
	const config = {
		llmBaseUrl: "http://unused.invalid/v1",
		llmApiKey: "test",
		defaultModel: "test",
		contextSize: 262144,
		workspace: "/tmp",
		memoryStore: {
			backend: "markdown",
			mem0: {
				userId: "remember-owner",
				collectionName: "inline",
				embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
				embeddingModel: "test",
				embeddingDims: 2,
			},
		},
		mcpServers: [],
		memoryContext: { enabled: true, user: { limit: 3, minScore: 0.5 }, assistant: { limit: 0, minScore: 0.8 } },
	} as Settings
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(config)
	const files = chatStore()
	fixtureSession(files, "remember-chat")
	const run = createPersistentChatRun("remember-chat")
	const exposure = createRunToolExposure({
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		mcpServers: [],
		toolContext: { sessionId: run.sessionId },
		permissionScope: { profile: "chat", settings: config, sessionId: run.sessionId },
		signal: run.abort.signal,
	})
	const input = { run, requestIndex: 0, workspace: "/tmp", toolExposure: exposure }
	const engine = markdownMemoryEngine(config)
	try {
		const invocations = parse(
			'I remember <remember>John prefers illustrated library books.</remember> <remember hidden="true">Mary recommended an astronomy book.</remember><remember hidden="true">John prefers illustrated library books.</remember>',
		).invocations
		for (const invocation of invocations) {
			const receipt = await executeShortcode(invocation, input)
			expect(receipt.continue).toBe(true)
			expect(JSON.stringify(receipt.messages)).toContain("inline_action_result")
			await executeShortcode(invocation, input)
		}
		emitRunText(run, "I remember John prefers illustrated library books. ")
		finishRun(run, "done")
		const hits = await engine.run("query", {})
		expect(hits.items).toHaveLength(2)
		const docs = await engine.run("get-many", { ids: hits.items.map((h) => h.id) })
		expect(docs.items.map((d) => memoryText(d.record)).sort()).toEqual(
			[...new Set(invocations.map((v) => v.content))].sort(),
		)
		for (const doc of docs.items) {
			expect(doc.record.title).toBeUndefined()
			expect(readFileSync(join(engine.root, doc.path), "utf8")).not.toContain('"title"')
			expect(originalAccounts(doc.record.body!, doc.record.sources)).toEqual([])
			expect(doc.record.sources).toEqual([
				expect.objectContaining({
					role: "assistant",
					kind: "context",
					session_id: run.sessionId,
					message_id: run.assistantMessageId,
					invocation_id: expect.stringContaining(run.id) as string,
				}),
			])
			const origin = doc.record.sources![0]
			const replay = await callBuiltinTool(
				"memory_record",
				{ action: "create", record: { body: memoryText(doc.record) } },
				{
					sessionId: run.sessionId,
					messageId: run.assistantMessageId,
					invocationId: origin.invocation_id as string,
				},
			)
			expect(replay).toMatchObject({ ok: true, data: { id: doc.record.id, replayed: true } })
		}
		const saved = files.messages(run.sessionId).find((m) => m.id === run.assistantMessageId)!
		expect(contentText(saved.content)).not.toContain("Mary recommended")
		expect(saved.content.parts.filter((p) => p.type === "tool_call")).toHaveLength(3)
		const wire = await toWireMessages(
			{ id: saved.id, role: "assistant", content: saved.content },
			{ sessionId: run.sessionId },
		)
		expect(JSON.stringify(wire)).toContain("inline_action_result")
		expect(wire.some((m) => "tool_calls" in m)).toBe(false)
		expect(
			compactSegments({ id: saved.id, role: "assistant", content: saved.content })
				.filter((s) => s.type === "text")
				.map((s) => s.text)
				.join(""),
		).not.toContain("Mary recommended")
		const other = markdownMemoryEngine({
			...config,
			memoryStore: { backend: "markdown", mem0: { userId: "other-remember-owner", collectionName: "inline" } },
		})
		expect((await other.run("query", {})).items).toEqual([])
		const user = files.appendMessage(run.sessionId, "user", "Which books does John prefer?")!
		await recallPendingMemories(run.sessionId, config)
		const recollections = await loadRecollections(run.sessionId, config)
		expect(recollections.get(user.id)).toHaveLength(2)
		expect(embedInputs.some((t) => t.includes("books"))).toBe(true)
		expect((await new MarkdownMemoryStore(config).list({})).items.every((m) => !m.title)).toBe(true)
	} finally {
		if (run.status === "running") finishRun(run, "cancelled")
		await new Promise<void>((r) => server.close(() => r()))
	}
})

it("reports denied and empty captures without publishing a memory", async () => {
	const config = {
		llmBaseUrl: "http://unused.invalid",
		llmApiKey: "test",
		defaultModel: "test",
		contextSize: 262144,
		workspace: "/tmp",
		mcpServers: [],
		memoryStore: { backend: "markdown", mem0: { userId: "remember-denied", collectionName: "inline" } },
		toolPermissions: { profiles: { chat: { default: "allow", tools: { memory_record: "deny" } } } },
	} as Settings
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(config)
	fixtureSession(chatStore(), "remember-denied")
	const run = createPersistentChatRun("remember-denied")
	const toolExposure = createRunToolExposure({
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		mcpServers: [],
		toolContext: { sessionId: run.sessionId },
		permissionScope: { profile: "chat", settings: config, sessionId: run.sessionId },
		signal: run.abort.signal,
	})
	try {
		const invocations = parse("<remember>John prefers books.</remember><remember/>").invocations
		for (const invocation of invocations) {
			const result = await executeShortcode(invocation, { run, requestIndex: 0, workspace: "/tmp", toolExposure })
			expect(JSON.stringify(result.messages)).toContain("failed")
		}
		expect((await markdownMemoryEngine(config).run("query", {})).items).toEqual([])
	} finally {
		finishRun(run, "done")
	}
})
