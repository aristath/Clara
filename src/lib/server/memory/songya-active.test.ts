import { testTokenCount } from "../../../server/test-tokenizer"
import { contextFrameFixture } from "../chat/context-frame-test-support"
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
} from "../../../../apps/clara-ui/src/browser/index.js"
import { songyaQuery, songyaWrite, songyaRecall, type SongyaPage } from "./songya-test-support"
import { startSongyaWeb } from "./songya-test-support"
import { loadRecollections } from "./recall-test-support"
import * as settingsModule from "../core/settings"
import { shutdownPool } from "../integrations/mcp-pool"
import { runWithUserContext } from "../core/users"
import { FileChatStore } from "../chat/file-store"
import { fixtureMessage, fixtureSession } from "../chat/file-test-support"
import { getBuiltinToolCatalog, callBuiltinTool } from "../tools/registry"
import { projectSystemContext } from "../chat/system-context"
import { withMessageReference } from "../chat/message-projection"
import { domainAPI } from "../../../server/test-domain-api"
import { settingsMutation } from "../core/settings-engine"

async function configuration() {
	await settingsMutation("save-device", { value: settings })
	return Response.json(await domainAPI("GET", "/api/memory/configuration", null))
}
async function stats() {
	await settingsMutation("save-device", { value: settings })
	return Response.json(await domainAPI("GET", "/api/memory/stats", null))
}
async function list({ url }: { url: URL }) {
	await settingsMutation("save-device", { value: settings })
	return Response.json(await domainAPI("GET", url.pathname + url.search, null))
}
async function get({ params }: { params: { id: string } }) {
	await settingsMutation("save-device", { value: settings })
	return Response.json(await domainAPI("GET", `/api/memory/memories/${encodeURIComponent(params.id)}`, null))
}

async function json<T>(response: Response): Promise<T> {
	return (await response.json()) as T
}
async function read(id: string) {
	return json<SongyaRecord>(await get({ params: { id } }))
}
let songyaWeb: Awaited<ReturnType<typeof startSongyaWeb>>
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
			if (req.url === "/api/token-count") {
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify(testTokenCount(JSON.parse(raw))))
				return
			}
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
		llmBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
		llmApiKey: "",
		defaultModel: "fixture",
		workspace: root,
		memoryContext: { enabled: true },
	}
	songyaWeb = await startSongyaWeb(store)
	settings.songyaBaseUrl = songyaWeb.url
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	vi.spyOn(settingsModule, "loadDeviceSettings").mockImplementation(() => settings)
	files = new FileChatStore(join(root, "chats"), "user-1")
	fixtureSession(files, "chat")
})
afterEach(async () => {
	await shutdownPool()
	await songyaWeb?.close()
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
				relations: [
					{ type: "related_to", target: { kind: "entities", name: "Alex", description: "A cello player" } },
				],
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

it("uses Songya for memory tools, browsing, stats and semantic recall", async () => {
	expect(getBuiltinToolCatalog().filter((t) => t.name.startsWith("memory_"))).toEqual([])
	await expect(callBuiltinTool("memory_create", { content: "Do not write" })).resolves.toBeNull()
	const id = await save("Alex played cello.")
	expect(await save("Alex played cello.")).toBe(id)
	await runWithUserContext("user-1", async () => {
		expect((await json<SongyaMemoryConfiguration>(await configuration())).engine).toBe("songya")
		expect((await json<SongyaMemoryStats>(await stats())).totalMemories).toBe(1)
		const page = await list({ url: new URL("http://test/api/memory/memories") })
		expect((await json<SongyaPage>(page)).items[0].id).toBe(id)
		expect((await read(id)).body).toContain("cello")
		fixtureMessage(files, "chat", "user", "orchestra")
		expect((await loadRecollections("chat", settings, files)).size).toBe(1)
		const device = await settingsMutation<Settings>("load-device")
		await settingsMutation("save-device", { value: { ...device, songyaBaseUrl: settings.songyaBaseUrl } })
		try {
			const trial = await domainAPI<MemoryRecallPreview>("POST", "/api/memory/recall-preview", {
				text: "orchestra",
			})
			expect(trial.candidates.find((r) => r.id === id)?.id).toBe(id)
		} finally {
			await settingsMutation("save-device", { value: device })
		}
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
			contextFrameFixture("Context"),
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
		const original = (await loadRecollections("chat", settings, files)).get(source)
		expect(original?.find((m) => m.id === id)?.id).toBe(id)
		await songyaWrite(settings, "save_memory", { id, append: "I felt joyful." }, "enrich")
		const updated = (await loadRecollections("chat", settings, files)).get(source)
		expect(updated?.slice(0, original?.length)).toEqual(original)
		expect(updated?.filter((m) => m.id === id).at(-1)?.content).toContain("joyful")
		const bad = { ...settings, songyaBaseUrl: "http://127.0.0.1:1" }
		expect(await loadRecollections("chat", bad, files)).toEqual(new Map([[source, []]]))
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
			(await loadRecollections("chat", settings, files))
				.get(source)
				?.filter((m) => m.id === id)
				.at(-1)?.content,
		).toContain("joyful")
		const result = await songyaRecall(settings, ["orchestra"])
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
		const request = (query: string) => list({ url: new URL(`http://test/api/memory/memories?${query}`) })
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
		await expect(get({ params: { id } })).rejects.toMatchObject({
			status: 503,
		})
		const identities = await list({ url: new URL("http://test/api/memory/memories?kind=entities") })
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
	const device = await settingsMutation<Settings>("load-device")
	await settingsMutation("save-device", { value: { ...device, songyaBaseUrl: settings.songyaBaseUrl } })
	const trial = () =>
		domainAPI<MemoryRecallPreview>("POST", "/api/memory/recall-preview", {
			text: "orchestra after an outage",
		})
	try {
		await runWithUserContext("user-1", async () => {
			const result = await trial()
			expect(result.status).toBe("unavailable")
			expect(result.candidates).toEqual([])
			expect(result.diagnostics?.length).toBeGreaterThan(0)
			expect((await read(id)).body).toContain("cello")
			await save("A memory saved while embedding service is offline.")
			embeddingsUnavailable = false
			expect((await trial()).candidates.some((r: { id: string }) => r.id === id)).toBe(true)
		})
	} finally {
		await settingsMutation("save-device", { value: device })
	}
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

it("accepts Songya's connected records without a score and uses changed server policy without local filters", async () => {
	const id = await save("A quiet garden afternoon.")
	const configPath = join(root, "memory", "config.json")
	const config = JSON.parse(readFileSync(configPath, "utf8")) as {
		recall: {
			direct_limit: number
			min_score: number
			search_kinds: string[]
			return_kinds: string[]
			connection_depth: number
			connected_limit: number
			relation_types: string[]
		}
	}
	config.recall = {
		direct_limit: 1,
		min_score: 0.9,
		search_kinds: ["entities"],
		return_kinds: ["memories"],
		connection_depth: 1,
		connected_limit: 3,
		relation_types: ["related_to"],
	}
	writeFileSync(configPath, JSON.stringify(config))
	const source = fixtureMessage(files, "chat", "user", "orchestra")
	await runWithUserContext("user-1", async () => {
		const recalled = (await loadRecollections("chat", settings, files)).get(source)
		expect(recalled).toHaveLength(1)
		expect(recalled?.[0]).toMatchObject({ id, score: null, reason: "connection", depth: 1 })
		expect(recalled?.[0].path?.[0].to).toBe(id)
		config.recall.connection_depth = 0
		writeFileSync(configPath, JSON.stringify(config))
		const policyRecall = await songyaRecall(settings, ["orchestra"])
		expect(policyRecall[0].items).toEqual([])
		expect((await loadRecollections("chat", settings, files)).get(source)).toEqual(recalled)
	})
})

it("shares folder records and durable files between Songya HTTP and Clara's MCP/query consumers", async () => {
	const id = await save("John kept a written note.")
	const bytes = "Mary's original letter.\nNo generated summary."
	const uploadResponse = await fetch(
		`${songyaWeb.url}/api/uploads/clara-file-receipt?scope=chat:user-1&filename=letter.txt`,
		{
			method: "PUT",
			headers: { "Content-Type": "application/octet-stream" },
			body: bytes,
		},
	)
	expect(uploadResponse.ok).toBe(true)
	const upload = (await uploadResponse.json()) as { upload: string }
	const tool = <T>(name: string, args: Record<string, unknown>, key: string) =>
		runWithUserContext("user-1", async () => {
			const result = (await songyaWrite(settings, name, args, key)) as { data: T }
			return result.data
		})
	const listing = await tool<{ revision: string }>("list_files", { id }, "clara-file-list")
	const args = { id, revision: listing.revision, upload: upload.upload }
	const attached = await tool<{ status: string; filename: string }>("attach_file", args, "clara-file-attach")
	expect(attached).toMatchObject({ status: "committed", filename: "letter.txt" })
	expect(await tool("attach_file", args, "clara-file-attach")).toEqual(attached)
	const text = await tool<{ text: string }>("read_file", { id, filename: "letter.txt" }, "clara-file-read")
	expect(text.text).toBe(bytes)
	expect(await (await fetch(`${songyaWeb.url}/api/records/${id}/files/letter.txt`)).text()).toBe(bytes)
	const result = await songyaQuery<{ record: { source: string; body: string } }>(settings, "read", { id })
	expect(result.record.source).toBe(`memories/${id}/record.md`)
	expect(result.record.body).toBe("John kept a written note.")
	expect(readFileSync(join(root, "memory", "memories", id, "letter.txt"), "utf8")).toBe(bytes)
})
