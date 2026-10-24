import { afterEach, describe, expect, it, vi } from "vitest"
import { recallPendingMemories, loadRecollections, startMemoryRecall, stopMemoryRecall } from "./context"
import { recallSource, relatedMemories } from "../chat/related-memories"
import { FileChatStore } from "../chat/file-store"
import { compactMessage } from "../chat/compaction"
import { compactSource, writeCompactRecord, readCompactRecord } from "../chat/compact-view"
import { markdownMemoryEngine } from "./markdown-config"
import { MarkdownMemoryStore } from "./markdown"
import * as settingsModule from "../core/settings"
import { normalizeContent } from "@clara/shared"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Settings } from "$lib/types/settings"
import type { MemorySearchMatch } from "./store"

const settings: Settings = {
	llmBaseUrl: "http://unused.invalid",
	llmApiKey: "test",
	defaultModel: "unused",
	contextSize: 0,
	workspace: "/tmp",
	mcpServers: [],
	memoryStore: { backend: "markdown", mem0: { userId: "recall-test", collectionName: "memories" } },
}
const directories: string[] = []
afterEach(() => {
	for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function setup() {
	const directory = mkdtempSync(join(tmpdir(), "clara-recall-"))
	directories.push(directory)
	const files = new FileChatStore(directory, "recall-test")
	files.create({
		format: 1,
		id: "chat",
		name: "Test",
		name_source: "manual",
		created_at: 1,
		updated_at: 1,
		agent_id: null,
		archived_at: null,
		meta: {},
	})
	return files
}
const hit = (id: string, relevance: number): MemorySearchMatch => ({
	id,
	content: "memory",
	relevance,
	similarity: relevance,
})
const entries = (files: FileChatStore) => relatedMemories(files.read("chat")!)

describe("contextual automatic recall", () => {
	it("searches each original visible message with separate limits, then filters without replacements", async () => {
		const files = setup()
		const user = files.appendMessage("chat", "user", "you go pop")!
		const assistant = files.appendMessage("chat", "assistant", {
			version: 2,
			parts: [
				{ type: "text", text: "<think>private reasoning</think>Clara's visible words" },
				{ type: "tool_result", id: "tool", name: "test", result: "not part of recall" },
			],
		})!
		const search = vi.fn(() =>
			Promise.resolve([hit("a", 0.9), hit("b", 0.6), hit("c", 0.4), hit("replacement", 0.99)]),
		)
		await recallPendingMemories("chat", settings, { files, search })
		expect(search.mock.calls).toEqual([
			["you go pop", { limit: 3, timeoutMs: 1800, requireSemantic: true }],
			["Clara's visible words", { limit: 1, timeoutMs: 1800, requireSemantic: true }],
		])
		expect(entries(files)[user.id].items).toEqual([
			{ id: "a", score: 0.9 },
			{ id: "b", score: 0.6 },
			{ id: "c", score: 0.4 },
		])
		expect(entries(files)[assistant.id].items).toEqual([{ id: "a", score: 0.9 }])
		const restarted = new FileChatStore(files.directory, "recall-test")
		await recallPendingMemories("chat", settings, { files: restarted, search })
		expect(search).toHaveBeenCalledTimes(2)
		expect(readFileSync(files.path("chat"), "utf8")).toContain('"related_memories"')
		expect(readFileSync(files.path("chat"), "utf8")).not.toContain('"content": "memory"')
	})

	it.each(["", " \n\t "])("does not query empty visible text %j", async (text) => {
		const files = setup()
		files.appendMessage("chat", "user", text)
		const search = vi.fn(() => Promise.resolve([]))
		await recallPendingMemories("chat", settings, { files, search })
		expect(search).not.toHaveBeenCalled()
		expect(Object.values(entries(files))[0].status).toBe("complete")
	})
	it.each(["enabled", "user", "assistant"] as const)(
		"honors %s disabling without imposing a minimum length",
		async (disabled) => {
			const files = setup()
			files.appendMessage("chat", "user", "a")
			files.appendMessage("chat", "assistant", "b")
			const search = vi.fn(() => Promise.resolve([]))
			await recallPendingMemories(
				"chat",
				{
					...settings,
					memoryContext: disabled === "enabled" ? { enabled: false } : { [disabled]: { limit: 0 } },
				},
				{ files, search },
			)
			expect(search).toHaveBeenCalledTimes(disabled === "enabled" ? 0 : 1)
		},
	)
	it("persists failures separately from no matches and retries after five minutes, not every step", async () => {
		const files = setup()
		const msg = files.appendMessage("chat", "user", "pasta")!
		let now = 1000
		const search = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([])
		await recallPendingMemories("chat", settings, { files, search, now: () => now })
		expect(entries(files)[msg.id]).toMatchObject({ status: "failed", items: [], retryAt: 301000 })
		await recallPendingMemories("chat", settings, { files, search, now: () => now })
		expect(search).toHaveBeenCalledTimes(1)
		now = 301001
		await recallPendingMemories("chat", settings, { files, search, now: () => now })
		expect(entries(files)[msg.id]).toMatchObject({ status: "complete", items: [] })
		expect(search).toHaveBeenCalledTimes(2)
	})
	it("joins concurrent callers and rejects late results after edits and deletion", async () => {
		const files = setup()
		const message = files.appendMessage("chat", "user", "pasta")!
		let finish!: (hits: MemorySearchMatch[]) => void
		const search = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<MemorySearchMatch[]>((r) => {
						finish = r
					}),
			)
			.mockResolvedValue([hit("garlic", 0.9)])
		const first = recallPendingMemories("chat", settings, { files, search })
		const second = recallPendingMemories("chat", settings, { files, search })
		files.updateMessage("chat", message.id, (m) => {
			m.content = normalizeContent("garlic")
		})
		finish([hit("pasta", 0.99)])
		await Promise.all([first, second])
		expect(entries(files)[message.id].items).toEqual([{ id: "garlic", score: 0.9 }])
		expect(search).toHaveBeenCalledTimes(2)
		const deleted = files.appendMessage("chat", "user", "delete me")!
		const waiting = recallPendingMemories("chat", settings, {
			files,
			search: () =>
				new Promise((r) => {
					finish = r
				}),
		})
		files.deleteMessage("chat", deleted.id)
		finish([hit("removed", 0.9)])
		await waiting
		expect(entries(files)[deleted.id]).toBeUndefined()
	})
	it("retrieves on finalization, never on streamed chunks or service startup", async () => {
		const files = setup()
		const search = vi.spyOn(MarkdownMemoryStore.prototype, "search").mockResolvedValue([])
		const load = vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
		try {
			startMemoryRecall()
			expect(search).not.toHaveBeenCalled()
			const message = files.appendMessage("chat", "assistant", "First words", { state: "streaming" })!
			files.updateMessage("chat", message.id, (m) => {
				m.content = normalizeContent("Streamed more words")
			})
			expect(search).not.toHaveBeenCalled()
			files.updateMessage("chat", message.id, (m) => {
				m.state = "final"
			})
			await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(1))
			await stopMemoryRecall()
			expect(search).toHaveBeenCalledWith("Streamed more words", {
				limit: 1,
				timeoutMs: 1800,
				requireSemantic: true,
			})
			expect(entries(files)[message.id].status).toBe("complete")
		} finally {
			await stopMemoryRecall()
			search.mockRestore()
			load.mockRestore()
		}
	})
	it.each(["autonomy", "worker"])(
		"ignores %s control prompts while recalling from Clara's own words",
		async (kind) => {
			const files = setup()
			files.update("chat", (chat) => {
				chat.metadata.meta.system =
					kind === "autonomy"
						? { kind, autonomyKind: "generic", ownerUserId: "clara" }
						: { kind, jobId: "fixture", ownerUserId: "recall-test" }
			})
			const control = files.appendMessage(
				"chat",
				"user",
				"Runtime instructions and an already supplied memory seed",
			)!
			const response = files.appendMessage("chat", "assistant", "I am reflecting on pasta")!
			const search = vi.fn(() => Promise.resolve([hit("pasta", 0.9)]))
			await recallPendingMemories("chat", settings, { files, search })
			expect(search).toHaveBeenCalledExactlyOnceWith("I am reflecting on pasta", {
				limit: 1,
				timeoutMs: 1800,
				requireSemantic: true,
			})
			expect(entries(files)[control.id]).toBeUndefined()
			expect(entries(files)[response.id].items).toEqual([{ id: "pasta", score: 0.9 }])
		},
	)
	it("does not backfill an old transcript without registered associations", async () => {
		const files = setup()
		files.update("chat", (chat) => {
			chat.messages.push({
				id: 999,
				session_id: "chat",
				role: "user",
				content: normalizeContent("old history"),
				created_at: 1,
				state: "final",
			})
		})
		const search = vi.fn(() => Promise.resolve([]))
		await recallPendingMemories("chat", settings, { files, search })
		expect(search).not.toHaveBeenCalled()
	})
	it("leaves message text, source hash and compaction unchanged when associations are published", async () => {
		const files = setup()
		const msg = files.appendMessage("chat", "user", "A detailed original message. ".repeat(30))!
		const before = files.messages("chat")[0]
		const subconcious = vi.fn((_prompt: string) =>
			Promise.resolve({ output: "A compact message.", finish_reason: "stop" }),
		)
		const record = await compactMessage(before, { subconcious }, new AbortController().signal)
		writeCompactRecord(files.directory, "chat", record)
		await recallPendingMemories("chat", settings, {
			files,
			search: () => Promise.resolve([hit("private-memory", 0.9)]),
		})
		const after = files.messages("chat")[0]
		expect(after.content).toEqual(before.content)
		expect(compactSource(after)).toBe(compactSource(before))
		expect(readCompactRecord(files.directory, "chat", after)).toEqual(record)
		expect(subconcious.mock.calls[0][0]).not.toContain("private-memory")
		expect(recallSource(after)).toBe(entries(files)[msg.id].source)
	})
	it("reconstructs current full standalone text, respects scope, and omits deleted memories without searching again", async () => {
		const files = setup()
		const engine = markdownMemoryEngine(settings)
		const saved = await engine.run("create", { title: "Pasta", body: "Original memory" })
		const message = files.appendMessage("chat", "user", "pasta")!
		const search = vi.fn(() => Promise.resolve([hit(saved.id, 0.9)]))
		await recallPendingMemories("chat", settings, { files, search })
		expect((await loadRecollections("chat", settings, files)).get(message.id)?.[0].content).toBe("Original memory")
		const memory = await engine.run("get", { id: saved.id })
		const long = "Updated full memory. ".repeat(500)
		await engine.run("patch", { id: saved.id, expected_hash: memory.hash, changes: { body: long } })
		expect(
			(await loadRecollections("chat", settings, new FileChatStore(files.directory))).get(message.id)?.[0]
				.content,
		).toBe(long)
		expect(
			await loadRecollections(
				"chat",
				{
					...settings,
					memoryStore: { backend: "markdown", mem0: { userId: "other", collectionName: "memories" } },
				},
				files,
			),
		).toEqual(new Map())
		const updated = await engine.run("get", { id: saved.id })
		await engine.run("delete", { id: saved.id, expected_hash: updated.hash })
		expect((await loadRecollections("chat", settings, files)).get(message.id)).toEqual([])
		await recallPendingMemories("chat", settings, { files, search })
		expect(search).toHaveBeenCalledTimes(1)
	})
	it("does not treat lexical fallback scores as semantic relevance", async () => {
		const store = new MarkdownMemoryStore({
			...settings,
			memoryStore: {
				backend: "markdown",
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingBaseUrl: "http://127.0.0.1:1/v1",
					collectionName: "offline",
				},
			},
		})
		await store.store({ content: "pasta" })
		await expect(store.search("pasta", { requireSemantic: true, timeoutMs: 2000 })).rejects.toThrow(
			"Semantic memory recall unavailable",
		)
	})
})

it("does not use a context-free continuation as a new autobiographical recall query", async () => {
	const files = setup()
	files.appendMessage("chat", "user", "Proceed")
	files.appendMessage("chat", "user", "Continue please.")
	files.appendMessage("chat", "user", "My dog's name is Ben.")
	const search = vi.fn(() => Promise.resolve([]))
	await recallPendingMemories("chat", settings, { files, search })
	expect(search.mock.calls).toEqual([["My dog's name is Ben.", { limit: 3, timeoutMs: 1800, requireSemantic: true }]])
})

it("omits old continuation recall and repeats a recalled memory only at its latest relevant source", async () => {
	const files = setup()
	const engine = markdownMemoryEngine(settings)
	const saved = await engine.run("create", { body: "An exact remembered feeling." })
	const old = files.appendMessage("chat", "user", "An original feeling.")!
	const latest = files.appendMessage("chat", "user", "The same feeling still matters.")!
	const proceed = files.appendMessage("chat", "user", "Proceed")!
	await recallPendingMemories("chat", settings, { files, search: () => Promise.resolve([hit(saved.id, 0.9)]) })
	files.update("chat", (chat) => {
		chat.metadata.meta.related_memories = {
			...entries(files),
			[proceed.id]: { ...entries(files)[latest.id], source: recallSource(proceed) },
		}
	})
	const before = readFileSync(files.path("chat"), "utf8")
	const recalled = await loadRecollections("chat", settings, files)
	expect(recalled.get(old.id)).toEqual([])
	expect(recalled.get(latest.id)?.map((item) => item.content)).toEqual(["An exact remembered feeling."])
	expect(recalled.has(proceed.id)).toBe(false)
	expect(readFileSync(files.path("chat"), "utf8")).toBe(before)
})
