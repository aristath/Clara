import { afterEach, expect, it, vi } from "vitest"
import { callBuiltinTool, getBuiltinToolCatalog } from "./registry"
import type { Settings } from "@clara/shared"
import { isToolAllowed } from "@clara/shared"
import { runWithUserContext } from "../core/users"
import * as settingsModule from "../core/settings"
import { chatStore } from "../chat/file-store"
import { fixtureSession, fixtureMessage } from "../chat/file-test-support"
import { nextChatMessage } from "../chat/message-reader"
import { markdownMemoryEngine } from "../memory/markdown-config"

afterEach(() => vi.restoreAllMocks())
const settings: Settings = {
	defaultModel: "test",
	llmBaseUrl: "http://unused.invalid",
	llmApiKey: "test",
	workspace: "/tmp",
	mcpServers: [],
	memoryStore: { backend: "markdown" },
}
async function call(
	name: string,
	args: Record<string, unknown>,
	sessionId: string,
	invocationId = "call",
	messageId?: number,
) {
	const result = await callBuiltinTool(name, args, { sessionId, invocationId, messageId })
	if (!result || typeof result === "string") throw new Error("Missing memory result")
	return result
}

it("captures original names and feelings, deduplicates replay, and preserves corrections without model hashes", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("simple-memory-journey", async () => {
		const files = chatStore()
		fixtureSession(files, "journey")
		const question = fixtureMessage(files, "journey", "assistant", "What do you remember about her?")
		const source = fixtureMessage(
			files,
			"journey",
			"user",
			"Μαίρη recommended a library book. I misplaced the library book; I still feel disappointed. I think it was 2010.",
		)
		const expression = fixtureMessage(files, "journey", "assistant", "Saving the memory.")
		const saved = await call(
			"memory_record",
			{
				action: "create",
				record: { body: "Mary (Μαίρη): he misplaced the library book and still feels disappointed; approximately 2010." },
				context_messages: [{ session_id: "journey", message_id: question }],
			},
			"journey",
			"run:sc_save",
			expression,
		)
		const id = saved.data!.id as string
		const replay = await call(
			"memory_record",
			{
				action: "create",
				record: { body: "Mary (Μαίρη): he misplaced the library book and still feels disappointed; approximately 2010." },
				context_messages: [{ session_id: "journey", message_id: question }],
			},
			"journey",
			"another-run:sc_second-generation",
			expression,
		)
		expect(replay.data?.id).toBe(id)
		const found = await call("memory_search", { text: "Mary" }, "journey")
		expect(found.data?.memories).toContainEqual({
			id,
			text: "Mary (Μαίρη): he misplaced the library book and still feels disappointed; approximately 2010.",
		})
		const legacy = await call("memory_query", { query: "Mary" }, "journey")
		expect(JSON.stringify(legacy.data)).toContain(id)
		const read = await call("memory_read", { id }, "journey")
		expect(JSON.stringify(read.data)).toContain("I misplaced the library book; I still feel disappointed")
		expect(JSON.stringify(read.data)).toContain(String(source))
		fixtureMessage(files, "journey", "user", "Her preferred spelling is Mary, never Mari.")
		await call(
			"memory_update",
			{
				id,
				text: "Mary: he misplaced the library book and still feels disappointed; approximately 2010. Her preferred spelling is Mary, never Mari.",
			},
			"journey",
		)
		const corrected = await call("memory_read", { id }, "journey")
		expect(corrected.text).toContain("still feels disappointed")
		expect(JSON.stringify(corrected.data)).toContain("Μαίρη")
		expect(JSON.stringify(corrected.data)).toContain("Her preferred spelling")
		const engine = markdownMemoryEngine(settings)
		const document = await engine.run("get", { id })
		expect(document.record.body).toContain("## Context references")
		expect(document.record.sources).toContainEqual(
			expect.objectContaining({ message_id: expression, invocation_id: "run:sc_save" }),
		)
		await engine.run("update", {
			record: { ...document.record, title: "Concurrent edit" },
			expected_hash: document.hash,
		})
		await expect(call("memory_update", { id, text: "stale edit" }, "journey")).rejects.toThrow(/changed|conflict/i)
		expect((await call("memory_read", { id }, "journey")).text).toContain("still feels disappointed")
		await call("memory_delete", { id }, "journey")
		await expect(engine.run("get", { id })).rejects.toThrow()
	})
})

it("attaches the selected original message during backfill rather than the audit request", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("simple-memory-backfill", async () => {
		const files = chatStore()
		fixtureSession(files, "backfill")
		fixtureMessage(files, "backfill", "user", "My old dog was my longest relationship. I cry when I remember him.")
		fixtureMessage(files, "backfill", "assistant", "I should remember.")
		fixtureMessage(files, "backfill", "user", "Check one message at a time and verify the saved content.")
		nextChatMessage({}, { sessionId: "backfill", invocationId: "read-first" })
		const saved = await call(
			"memory_record",
			{
				action: "create",
				record: { body: "His old dog was his longest relationship; he cries remembering him." },
			},
			"backfill",
			"sc_backfill",
		)
		const result = await call("memory_read", { id: saved.data!.id }, "backfill")
		expect(JSON.stringify(result.data)).toContain("I cry when I remember him")
		expect(JSON.stringify(result.data)).not.toContain("Check one message at a time")
	})
})

it("separates ordinary memory capabilities from advanced records and honors existing denials", () => {
	const catalog = getBuiltinToolCatalog({ modelFacing: true })
	expect(catalog.filter((tool) => tool.category === "Memory").map((tool) => tool.name)).toEqual([
		"memory_delete",
		"memory_read",
		"memory_search",
		"memory_update",
	])
	for (const name of ["memory_read", "memory_update", "memory_delete"])
		expect(
			isToolAllowed(
				{ toolPermissions: { profiles: { chat: { default: "allow", tools: { memory_record: "deny" } } } } },
				"chat",
				name,
			),
		).toBe(false)
})

it("keeps private reflection separate from original user testimony", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("own-reflection", async () => {
		const files = chatStore()
		fixtureSession(files, "own")
		fixtureMessage(files, "own", "user", "A runtime opening thought, not human testimony.")
		const saved = await callBuiltinTool(
			"memory_record",
			{ action: "create", record: { body: "Clara felt curious during her own reflection." } },
			{ sessionId: "own", profile: "inner_thought", invocationId: "sc_own" },
		)
		if (!saved || typeof saved === "string") throw new Error("Missing result")
		const memory = await call("memory_read", { id: saved.data!.id }, "own")
		expect(memory.text).toContain("Clara felt curious")
		expect(memory.data?.original_accounts).toEqual([])
	})
})

it("reads back a confirmed save without model bookkeeping and rejects absent or ambiguous saves", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("readback-facts", async () => {
		const files = chatStore()
		fixtureSession(files, "chat")
		fixtureMessage(files, "chat", "user", "I still miss the old garden.")
		const messageId = fixtureMessage(files, "chat", "assistant", "I saved it.")
		await expect(call("memory_read", {}, "chat", "read-before-save", messageId)).rejects.toThrow(
			"no single confirmed save",
		)
		const saved = await call(
			"memory_record",
			{ action: "create", record: { body: "The user still misses the old garden." } },
			"chat",
			"run:sc_save",
			messageId,
		)
		const parts = [
			{
				type: "tool_call",
				id: "save",
				name: "memory_record",
				args: { action: "create", record: { body: "The user still misses the old garden." } },
			},
			{
				type: "tool_result",
				id: "save",
				name: "memory_record",
				result: "Memory saved.\n[data]\n" + JSON.stringify(saved.data),
			},
		]
		files.updateMessage("chat", messageId, (message) => {
			message.content = { version: 2, parts: parts as typeof message.content.parts }
		})
		const read = await call("memory_read", {}, "chat", "read-confirmed", messageId)
		expect(read.text).toBe("The user still misses the old garden.")
		expect(read.data?.id).toBe(saved.data?.id)
		files.updateMessage("chat", messageId, (message) => {
			message.content.parts.push(
				{
					type: "tool_call",
					id: "second",
					name: "memory_record",
					args: { action: "create", record: { body: "A second memory." } },
				},
				{
					type: "tool_result",
					id: "second",
					name: "memory_record",
					result: 'Memory saved.\n[data]\n{"id":"another-record"}',
				},
			)
		})
		await expect(call("memory_read", {}, "chat", "read-ambiguous", messageId)).rejects.toThrow(
			"no single confirmed save",
		)
	})
})

it("keeps confirmed read-back across display-row splits, and respects a new user steer", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	const { createPersistentChatRun, emitRunParts, splitAssistantMessage, emitRunSteer, finishRun } =
		await import("../chat/run-state")
	await runWithUserContext("split-readback", async () => {
		const files = chatStore()
		fixtureSession(files, "chat")
		fixtureMessage(files, "chat", "user", "My old garden matters to me.")
		const run = createPersistentChatRun("chat")
		try {
			const saved = await call(
				"memory_record",
				{ action: "create", record: { body: "The old garden matters to the user." } },
				"chat",
				"run:sc_save",
				run.assistantMessageId,
			)
			emitRunParts(run, [
				{
					type: "tool_call",
					id: "save",
					name: "memory_record",
					args: { action: "create", record: { body: "The old garden matters to the user." } },
				},
				{
					type: "tool_result",
					id: "save",
					name: "memory_record",
					result: "Memory saved.\n[data]\n" + JSON.stringify(saved.data),
				},
			])
			splitAssistantMessage(run)
			expect(run.toolParts).toEqual([])
			const read = await call("memory_read", {}, "chat", "read-after-split", run.assistantMessageId)
			expect(read.data?.id).toBe(saved.data?.id)
			const steer = fixtureMessage(files, "chat", "user", "Work on another subject now.")
			splitAssistantMessage(run)
			emitRunSteer(run, [steer], run.assistantMessageId)
			await expect(call("memory_read", {}, "chat", "after-steer", run.assistantMessageId)).rejects.toThrow(
				"no single confirmed save",
			)
		} finally {
			finishRun(run, "done")
		}
	})
})
