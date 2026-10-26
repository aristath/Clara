import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { textContent } from "@clara/shared"
import { FileChatStore } from "./file-store"
import { readDocument, updateDocument, writeDocument } from "./document"
import { fixtureSession } from "./file-test-support"
import { ToolJobStore } from "../tools/jobs/store"
import { ToolJobExecutor } from "../tools/jobs/executor"
import { recoverFileChats } from "./recovery"
import { closeJobFiles } from "../tools/jobs/files"
import { readCompactRecord, writeCompactRecord, compactSource } from "./compact-view"
import { cachedMessageEmbeddings, clearMessageEmbeddings } from "./message-embeddings"
import type { Settings } from "@clara/shared"
const roots: string[] = []
function setup() {
	const root = mkdtempSync(join(tmpdir(), "clara-document-engine-"))
	roots.push(root)
	const files = new FileChatStore(join(root, "chats"), "user-1")
	fixtureSession(files, "chat")
	return { root, files, jobs: new ToolJobStore(join(root, "actions")) }
}
afterEach(() => {
	closeJobFiles()
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
it("publishes only finished streamed text and preserves independent state changes", () => {
	const { files } = setup()
	const message = files.appendMessage("chat", "assistant", "", { state: "streaming" })!
	const initial = readFileSync(files.path("chat"), "utf8")
	for (let i = 1; i <= 20; i++)
		files.updateMessage("chat", message.id, (message) => {
			message.content = textContent("stream " + i)
		})
	expect(readFileSync(files.path("chat"), "utf8")).toBe(initial)
	expect(files.messages("chat", { includeStreaming: true })[0].content).toEqual(textContent("stream 20"))
	updateDocument(files.directory, "chat", (chat) => {
		chat.note = "Keep this note"
	})
	files.updateMessage("chat", message.id, (message) => {
		message.state = "final"
	})
	expect(readDocument(files.directory, "chat")?.note).toBe("Keep this note")
	expect(readDocument(files.directory, "chat")?.messages[0].content).toEqual(textContent("stream 20"))
	expect(readdirSync(files.directory)).toEqual(expect.arrayContaining(["chat.md"]))
	expect(existsSync(join(files.directory, ".live"))).toBe(false)
})
it("rejects stale snapshots after another update and after manual edits", () => {
	const { files } = setup()
	const stale = files.read("chat")!
	updateDocument(files.directory, "chat", (chat) => {
		chat.note = "new"
	})
	expect(() => files.write(stale)).toThrow(/concurrently/)
	const direct = readDocument(files.directory, "chat")!
	writeFileSync(
		files.path("chat"),
		readFileSync(files.path("chat"), "utf8").replace('"name":"chat"', '"name":"Changed manually"'),
	)
	direct.note = "overwrite"
	expect(() => writeDocument(files.directory, direct)).toThrow(/concurrently/)
	expect(files.read("chat")?.metadata.name).toBe("Changed manually")
})
it("loses only unfinished in-memory text on a cold restart and preserves accepted actions", () => {
	const { files, jobs } = setup()
	const empty = files.appendMessage("chat", "assistant", "Uncommitted words", { state: "streaming" })!
	const source = files.appendMessage("chat", "assistant", "More uncommitted words", { state: "streaming" })!
	const job = jobs.create({
		name: "generate_image",
		callId: "pending",
		args: { prompt: "garden" },
		mode: "async",
		owner: { userId: "user-1", sessionId: "chat", messageId: source.id, runId: "crash", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	const cold = new FileChatStore(files.directory, "user-1", false)
	recoverFileChats(cold, 100)
	expect(cold.messages("chat").some((message) => message.id === empty.id)).toBe(false)
	expect(cold.messages("chat")[0]).toMatchObject({ id: source.id, state: "final", content: { parts: [] } })
	expect(jobs.getMetadata(job.id)?.owner.messageId).toBe(source.id)
	expect(readFileSync(files.path("chat"), "utf8")).not.toContain("Uncommitted words")
})
it.each(["revert", "delete"])(
	"cancels accepted work after %s without executing it or retaining removed context",
	async (operation) => {
		const { files, jobs } = setup()
		const source = files.appendMessage("chat", "assistant", "Words being removed")!
		const job = jobs.create({
			name: "generate_image",
			callId: "pending",
			args: { prompt: "garden" },
			mode: "async",
			owner: { userId: "user-1", sessionId: "chat", messageId: source.id, runId: "cancel", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		if (operation === "delete") files.delete("chat")
		else files.deleteMessage("chat", source.id)
		expect(jobs.getMetadata(job.id)?.cancelRequested).toBe(true)
		expect(readFileSync(files.path("chat"), "utf8")).not.toContain("Words being removed")
		const execute = vi.fn(() => Promise.resolve({ ok: true, text: "Must not execute" }))
		const executor = new ToolJobExecutor(jobs, { execute, deliver: () => Promise.resolve(true) })
		await executor.tick()
		expect(execute).not.toHaveBeenCalled()
		expect(jobs.listMetadata()).toEqual([])
		if (operation === "delete") expect(existsSync(files.path("chat"))).toBe(false)
		else expect(files.read("chat")?.messages).toEqual([])
		await executor.shutdown()
	},
)
it("stores accepted actions atomically with their source message and keeps the outcome after retirement", () => {
	const { files, jobs, root } = setup()
	const source = files.appendMessage("chat", "assistant", "Making an image.")!
	const input = {
		name: "generate_image",
		callId: "image",
		args: { prompt: "A garden" },
		mode: "async" as const,
		owner: { userId: "user-1", sessionId: "chat", messageId: source.id, runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	}
	const job = jobs.create(input)
	expect(files.read("chat")?.messages[0].actions?.[job.id].meta.status).toBe("queued")
	closeJobFiles(jobs.root)
	const reopened = new ToolJobStore(jobs.root)
	expect(reopened.create(input).id).toBe(job.id)
	reopened.finish(job.id, "succeeded", {
		ok: true,
		text: "Image saved.",
		attachments: [{ assetId: "image", filename: "garden.png" }],
	})
	reopened.markDelivered(job.id)
	expect(reopened.listMetadata()).toEqual([])
	expect(files.read("chat")?.messages[0].actions?.[job.id].meta.archived).toBe(true)
	expect(readFileSync(files.path("chat"), "utf8")).toContain("Image saved.")
	expect(readdirSync(root)).toEqual(["chats"])
})
it("stores standalone generation state without requiring a chat", () => {
	const { jobs, root } = setup()
	const job = jobs.create({
		name: "generate_video",
		callId: "video",
		args: { prompt: "A garden" },
		mode: "async",
		owner: { userId: "user-1", runId: "library", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	expect(readdirSync(join(root, "actions"))).toEqual([job.id + ".md"])
	closeJobFiles(jobs.root)
	expect(new ToolJobStore(jobs.root).get(job.id)?.args.prompt).toBe("A garden")
})
it("keeps completed inputs/results once while reconstructing the full typed outcome", () => {
	const { files, jobs } = setup()
	const args = { prompt: "A unique garden prompt" }
	const data = { id: "generated-garden", detail: "All useful result data" }
	const source = files.appendMessage("chat", "assistant", {
		version: 2,
		parts: [
			{ type: "tool_call", id: "call", name: "generate_image", args },
			{
				type: "tool_result",
				id: "call",
				name: "generate_image",
				result: "Image saved.\n[data]\n" + JSON.stringify(data),
			},
		],
	})!
	const job = jobs.create({
		name: "generate_image",
		callId: "call",
		args,
		mode: "wait",
		owner: { userId: "user-1", sessionId: "chat", messageId: source.id, runId: "once", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	jobs.finish(job.id, "succeeded", { ok: true, text: "Image saved.", data })
	jobs.markDelivered(job.id)
	closeJobFiles(jobs.root)
	const reopened = new ToolJobStore(jobs.root)
	expect(reopened.getArguments(job.id)).toEqual(args)
	expect(reopened.getResult(job.id)).toMatchObject({ ok: true, text: "Image saved.", data })
	const text = readFileSync(files.path("chat"), "utf8")
	expect(text.split(JSON.stringify(data))).toHaveLength(2)
	expect(files.read("chat")?.messages[0].actions?.[job.id].payloads).not.toHaveProperty("args.json")
	files.updateMessage("chat", source.id, (message) => {
		const part = message.content.parts.find((part) => part.type === "tool_result")!
		if (part.type === "tool_result") part.result = "Deliberately edited result."
	})
	expect(() => reopened.getResult(job.id)).toThrow(/edited/)
})
it("keeps compaction with the original and refuses a result computed for edited content", () => {
	const { files } = setup()
	const message = files.appendMessage("chat", "user", "An original discussion.")!
	const record = {
		version: 4,
		messageId: message.id,
		source: compactSource(message),
		methods: ["model"],
		createdAt: 1,
		segments: [{ type: "text" as const, text: "Discussion." }],
	}
	writeCompactRecord(files.directory, "chat", record)
	expect(readCompactRecord(files.directory, "chat", message)?.segments[0].text).toBe("Discussion.")
	files.updateMessage("chat", message.id, (message) => {
		message.content = textContent("Edited discussion.")
	})
	writeCompactRecord(files.directory, "chat", record)
	expect(files.read("chat")?.messages[0].compact).toBeUndefined()
	expect(existsSync(join(files.directory, ".compact"))).toBe(false)
})
it("reuses message vectors in memory, invalidates changed text/config and creates no embedding files", async () => {
	const { files } = setup()
	const message = files.appendMessage("chat", "user", "A garden.")!
	const settings = {
		memoryStore: { mem0: { embeddingModel: "test", embeddingDims: 2, embeddingBaseUrl: "http://unused/v1" } },
	} as Settings
	const embed = vi.fn((texts: string[]) => Promise.resolve(texts.map(() => [1, 0])))
	const run = () =>
		cachedMessageEmbeddings(
			files.directory,
			"chat",
			files.messages("chat"),
			settings,
			() => files.read("chat"),
			undefined,
			embed,
		)
	await run()
	await run()
	expect(embed).toHaveBeenCalledTimes(1)
	files.updateMessage("chat", message.id, (message) => {
		message.content = textContent("A forest.")
	})
	await run()
	expect(embed).toHaveBeenCalledTimes(2)
	settings.memoryStore!.mem0!.embeddingModel = "new-model"
	await run()
	expect(embed).toHaveBeenCalledTimes(3)
	clearMessageEmbeddings(files.directory, "chat")
	await run()
	expect(embed).toHaveBeenCalledTimes(4)
	expect(readdirSync(files.directory).some((name) => name.endsWith(".json"))).toBe(false)
})
