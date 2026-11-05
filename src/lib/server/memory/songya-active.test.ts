import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { join, resolve, relative } from "node:path"
import type {
	Settings,
	SongyaRecord,
	SongyaMemoryStats,
	SongyaMemoryConfiguration,
	MemoryRecallPreview,
} from "@clara/shared"
import { isLegacyMemory } from "./active"
import { songyaQuery, songyaWrite, type SongyaRecall, type SongyaPage } from "./songya"
import { loadRecollections } from "./context"
import { MemoryConsolidator, startMemoryConsolidation, stopMemoryConsolidation } from "./consolidation-service"
import * as legacy from "./markdown-config"
import * as settingsModule from "../core/settings"
import { shutdownPool } from "../integrations/mcp-pool"
import { runWithUserContext } from "../core/users"
import { FileChatStore } from "../chat/file-store"
import { fixtureMessage, fixtureSession } from "../chat/file-test-support"
import { getBuiltinToolCatalog, callBuiltinTool } from "../tools/registry"
import { projectSystemContext } from "../chat/system-context"
import { withMessageReference } from "../chat/message-projection"
import { GET as configuration } from "../../../server/routes/api/memory/configuration/route"
import { GET as stats } from "../../../server/routes/api/memory/stats/route"
import { GET as list } from "../../../server/routes/api/memory/memories/route"
import { GET as get } from "../../../server/routes/api/memory/memories/[id]/route"
import { POST as preview } from "../../../server/routes/api/memory/recall-preview/route"

async function json<T>(response: Response): Promise<T> {
	return (await response.json()) as T
}
async function read(id: string) {
	return json<SongyaRecord>(await get({ params: { id } } as unknown as Parameters<typeof get>[0]))
}
let root: string,
	settings: Settings,
	server: Server,
	inputs: { input: string; model: string }[],
	files: FileChatStore,
	embeddingsUnavailable: boolean
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-active-songya-"))
	inputs = []
	embeddingsUnavailable = false
	server = createServer((req, res) => {
		let raw = ""
		req.on("data", (b: Buffer) => (raw += b.toString()))
		req.on("end", () => {
			const body = JSON.parse(raw) as { input: string; model: string }
			inputs.push(body)
			if (embeddingsUnavailable) {
				res.writeHead(503)
				res.end()
				return
			}
			const musical = /cello|orchestra/.test(body.input)
			res.setHeader("content-type", "application/json")
			res.end(
				JSON.stringify({
					data: [
						{
							embedding:
								body.model === "wide" ? (musical ? [1, 0, 0] : [0, 1, 0]) : musical ? [1, 0] : [0, 1],
						},
					],
				}),
			)
		})
	})
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
	const store = join(root, "memory")
	mkdirSync(store)
	writeFileSync(
		join(store, "config.json"),
		JSON.stringify({
			embeddings: {
				model: "fixture",
				base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
			},
		}),
	)
	settings = {
		mcpServers: [{ name: "songya", command: resolve(".bin/songya-mcp"), args: ["--store", store] }],
		llmBaseUrl: "http://unused",
		llmApiKey: "",
		defaultModel: "fixture",
		workspace: root,
		memoryContext: { user: { limit: 3, minScore: 0.7 }, assistant: { limit: 0 } },
	}
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	vi.spyOn(settingsModule, "loadDeviceSettings").mockImplementation(() => settings)
	files = new FileChatStore(join(root, "chats"), "user-1")
	fixtureSession(files, "chat")
})
afterEach(async () => {
	await stopMemoryConsolidation()
	await shutdownPool()
	server.closeAllConnections()
	await new Promise<void>((r) => server.close(() => r()))
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})

async function save(text: string, user?: string, key = text) {
	const result = (await runWithUserContext("user-1", () =>
		songyaWrite(
			settings,
			"save_memory",
			{
				text,
				...(user ? { user } : {}),
				entities: [{ name: "Alex", description: "A cello player", relation: "about" }],
			},
			key,
		),
	)) as { data: { id: string; status?: string } }
	expect(result.data.id).toMatch(/^m_/)
	return result.data.id
}

it("uses the same shorthand registration paths for MCP writes and application queries", async () => {
	await save("A cello rehearsal.")
	await shutdownPool()
	settings.mcpServers[0].args = ["--store", `~/${relative(homedir(), join(root, "memory"))}`]
	const listing = await songyaQuery<SongyaPage>(settings, "list", { owners: ["user-1"], kind: "memories" })
	expect(listing.items).toHaveLength(1)
	await save("Another cello rehearsal.")
	expect((await songyaQuery<SongyaPage>(settings, "list", { owners: ["user-1"], kind: "memories" })).items).toHaveLength(
		2,
	)
})

it("defaults to Songya, preserves accepted legacy work, and never opens legacy storage through active paths", async () => {
	const old = legacy.markdownMemoryRoot({ userId: "user-1", collectionName: "retained-legacy" })
	mkdirSync(old, { recursive: true })
	writeFileSync(
		join(old, ".consolidation.json"),
		'{"version":2,"pending":{"accepted-capture":{"owner":"user-1","retryAt":0}}}',
	)
	const pending = readFileSync(join(old, ".consolidation.json"))
	settings.memoryStore = { userId: "user-1", collectionName: "retained-legacy" }
	const engine = vi.spyOn(legacy, "markdownMemoryEngine")
	expect(isLegacyMemory(settings)).toBe(false)
	expect(getBuiltinToolCatalog().filter((t) => t.name.startsWith("memory_"))).toEqual([])
	await expect(callBuiltinTool("memory_create", { content: "Do not write" })).rejects.toThrow("disabled")
	const id = await save("Alex played cello.")
	expect(await save("Alex played cello.")).toBe(id)
	await runWithUserContext("user-1", async () => {
		expect((await json<SongyaMemoryConfiguration>(await configuration())).engine).toBe("songya")
		expect((await json<SongyaMemoryStats>(await stats())).totalMemories).toBe(1)
		const page = await list({ url: new URL("http://test/api/memory/memories") } as Parameters<typeof list>[0])
		expect((await json<SongyaPage>(page)).items[0].id).toBe(id)
		expect((await read(id)).body).toContain("cello")
		fixtureMessage(files, "chat", "user", "orchestra")
		expect((await loadRecollections("chat", settings, files)).size).toBe(1)
		const trial = await preview({
			request: new Request("http://test", { method: "POST", body: JSON.stringify({ text: "orchestra" }) }),
		} as Parameters<typeof preview>[0])
		expect((await json<MemoryRecallPreview>(trial)).candidates.find((r) => r.id === id)?.id).toBe(id)
		startMemoryConsolidation()
		const worker = new MemoryConsolidator(
			() => false,
			() => new Date(2026, 0, 1, 3).getTime(),
			0,
		)
		try {
			await worker.tick()
		} finally {
			await worker.stop()
		}
	})
	expect(engine).not.toHaveBeenCalled()
	expect(readFileSync(join(old, ".consolidation.json"))).toEqual(pending)
	expect(() => legacy.markdownMemoryEngine(settings)).toThrow("disabled")
	const enabled = { ...settings, memoryEngine: "legacy" as const }
	expect(isLegacyMemory(enabled)).toBe(true)
	expect(legacy.markdownMemoryEngine(enabled).root).toContain("retained-legacy")
	expect(
		(
			await legacy
				.markdownMemoryEngine(enabled)
				.run("create", { id: "rollback-fixture", body: "The explicitly re-enabled engine works." })
		).id,
	).toBe("rollback-fixture")
	expect(
		(JSON.parse(readFileSync(join(old, ".consolidation.json"), "utf8")) as { pending: Record<string, unknown> })
			.pending["accepted-capture"],
	).toEqual({
		owner: "user-1",
		retryAt: 0,
	})
})

it("recovers a lost acknowledgement without duplicating a native MCP append", async () => {
	const id = await save("A cello rehearsal.")
	await runWithUserContext("user-1", async () => {
		const input = { id, append: "I felt joyful afterwards." }
		await songyaWrite(settings, "save_memory", input, "original-run:original-call")
		await shutdownPool()
		await songyaWrite(settings, "save_memory", input, "original-run:original-call")
		const result = await songyaQuery<{ record: { body: string } }>(settings, "read", { id })
		expect(result.record.body.split("I felt joyful afterwards.")).toHaveLength(2)
	})
})

it("injects current-user plus Clara memories, retains follow-up context, reuses queries and leaves the transcript untouched", async () => {
	const userOne = await save("Our cello rehearsal.")
	const clara = await save("I loved the cello performance.", "clara")
	await save("Mary played cello.", "user-2")
	const first = fixtureMessage(files, "chat", "user", "orchestra")
	const followup = fixtureMessage(files, "chat", "user", "How did she feel?")
	const transcript = readFileSync(files.path("chat"))
	await runWithUserContext("user-1", async () => {
		const recalled = await loadRecollections("chat", settings, files)
		expect(
			recalled
				.get(first)
				?.filter((m) => m.id.startsWith("m_"))
				.map((m) => m.id)
				.sort(),
		).toEqual([userOne, clara].sort())
		expect(recalled.get(followup)).toEqual([])
		const count = inputs.length
		await loadRecollections("chat", settings, files)
		expect(inputs.length).toBe(count)
		expect(inputs.map((r) => r.input)).toContain("How did she feel?")
		expect(inputs.every((r) => r.model === "fixture")).toBe(true)
		const projected = projectSystemContext(
			{ template: { kind: "default", path: "fixture", sha256: "fixture" }, render: () => "Context" },
			[
				{ role: "system", content: "Context" },
				withMessageReference({ role: "user", content: "orchestra" }, { sessionId: "chat", messageId: first })!,
				withMessageReference(
					{ role: "user", content: "How did she feel?" },
					{ sessionId: "chat", messageId: followup },
				)!,
			],
			{ recollections: recalled, tokenLimit: 10000 },
		)
		expect(JSON.stringify(projected.messages)).toContain(userOne)
		expect(JSON.stringify(projected.messages)).toContain(clara)
		expect(readFileSync(files.path("chat"))).toEqual(transcript)
	})
})

it("continues with previous usable context during an outage and recovers edits without legacy fallback", async () => {
	const id = await save("A cello rehearsal.")
	const source = fixtureMessage(files, "chat", "user", "orchestra")
	await runWithUserContext("user-1", async () => {
		expect((await loadRecollections("chat", settings, files)).get(source)?.find((m) => m.id === id)?.id).toBe(id)
		await songyaWrite(settings, "save_memory", { id, append: "I felt joyful." }, "enrich")
		expect(
			(await loadRecollections("chat", settings, files)).get(source)?.find((m) => m.id === id)?.content,
		).toContain("joyful")
		const bad = { ...settings, mcpServers: [] }
		expect(await loadRecollections("chat", bad, files)).toEqual(new Map())
		// Same store temporarily unavailable: preserve known context, not authoritative emptiness.
		const renamed = join(root, "offline")
		const { renameSync } = await import("node:fs")
		renameSync(join(root, "memory"), renamed)
		try {
			expect((await loadRecollections("chat", settings, files)).get(source)?.find((m) => m.id === id)?.id).toBe(
				id,
			)
		} finally {
			rmSync(join(root, "memory"), { recursive: true, force: true })
			renameSync(renamed, join(root, "memory"))
		}
		expect(
			(await loadRecollections("chat", settings, files)).get(source)?.find((m) => m.id === id)?.content,
		).toContain("joyful")
		const result = await songyaQuery<SongyaRecall[]>(settings, "recall", {
			owners: ["user-1", "clara"],
			queries: [{ text: "orchestra", limit: 1 }],
		})
		expect(result[0].mode).toBe("semantic")
		expect(
			(await songyaQuery<{ items: unknown[] }>(settings, "list", { owners: ["all"], kind: "memories" })).items,
		).toHaveLength(1)
	})
})

it("uses the store's changed model for historical queries and records, including different vector dimensions", async () => {
	const id = await save("A cello rehearsal.")
	const source = fixtureMessage(files, "chat", "user", "orchestra")
	await runWithUserContext("user-1", async () => {
		await loadRecollections("chat", settings, files)
		const configPath = join(root, "memory", "config.json")
		const config = JSON.parse(readFileSync(configPath, "utf8")) as { embeddings: { model: string } }
		config.embeddings.model = "wide"
		writeFileSync(configPath, JSON.stringify(config))
		const result = await loadRecollections("chat", settings, files)
		expect(result.get(source)?.some((m) => m.id === id)).toBe(true)
		expect(inputs.filter((r) => r.model === "wide").map((r) => r.input)).toContain("orchestra")
		const count = inputs.length
		await loadRecollections("chat", settings, files)
		expect(inputs).toHaveLength(count)
	})
})

it("keeps an explicit all-user query available while ordinary browsing and stats select current user plus Clara", async () => {
	const userOne = await save("A cello rehearsal.")
	const clara = await save("Clara at the cello rehearsal.", "clara")
	const userTwo = await save("Mary at the cello rehearsal.", "user-2")
	await runWithUserContext("user-1", async () => {
		const request = (query: string) =>
			list({ url: new URL(`http://test/api/memory/memories?${query}`) } as Parameters<typeof list>[0])
		const own = await json<SongyaPage>(await request(""))
		expect(own.items.map((r: { id: string }) => r.id).sort()).toEqual([userOne, clara].sort())
		expect((await json<SongyaMemoryStats>(await stats())).totalMemories).toBe(2)
		expect((await json<SongyaPage>(await request("user=all"))).items.map((r: { id: string }) => r.id)).toContain(
			userTwo,
		)
		expect((await json<SongyaPage>(await request("kind=entities&user=user-2"))).items).toHaveLength(1)
	})
})

it("reports incomplete reads as unavailable, preserves healthy identities and does not claim missing memories were deleted", async () => {
	const id = await save("A cello rehearsal.")
	const { renameSync } = await import("node:fs")
	const path = join(root, "memory", "memories"),
		held = join(root, "held-memories")
	renameSync(path, held)
	writeFileSync(path, "temporarily blocked")
	try {
		await expect(get({ params: { id } } as unknown as Parameters<typeof get>[0])).rejects.toMatchObject({
			status: 503,
		})
		const identities = await list({ url: new URL("http://test/api/memory/memories?kind=entities") } as Parameters<
			typeof list
		>[0])
		expect((await json<SongyaPage>(identities)).items).toHaveLength(1)
	} finally {
		rmSync(path)
		renameSync(held, path)
	}
	expect((await read(id)).body).toContain("cello")
})

it("reports an embedding outage honestly while reads and durable writes continue, then recovers", async () => {
	const id = await save("A cello rehearsal.")
	embeddingsUnavailable = true
	const trial = () =>
		preview({
			request: new Request("http://test", {
				method: "POST",
				body: JSON.stringify({ text: "orchestra after an outage" }),
			}),
		} as Parameters<typeof preview>[0])
	await runWithUserContext("user-1", async () => {
		const result = await json<MemoryRecallPreview>(await trial())
		expect(result.status).toBe("unavailable")
		expect(result.candidates).toEqual([])
		expect(result.diagnostics?.length).toBeGreaterThan(0)
		expect((await read(id)).body).toContain("cello")
		await save("A memory saved while embedding service is offline.")
		embeddingsUnavailable = false
		expect(
			(await json<MemoryRecallPreview>(await trial())).candidates.some((r: { id: string }) => r.id === id),
		).toBe(true)
	})
})

it("retains prior memories when one record directory is temporarily unavailable instead of treating it as deletion", async () => {
	const id = await save("A cello rehearsal.")
	const source = fixtureMessage(files, "chat", "user", "orchestra")
	const { renameSync } = await import("node:fs")
	const path = join(root, "memory", "memories"),
		held = join(root, "held-memories")
	await runWithUserContext("user-1", async () => {
		await loadRecollections("chat", settings, files)
		renameSync(path, held)
		try {
			const result = await loadRecollections("chat", settings, files)
			expect(result.get(source)?.some((r) => r.id === id)).toBe(true)
		} finally {
			rmSync(path, { recursive: true, force: true })
			renameSync(held, path)
		}
	})
})
