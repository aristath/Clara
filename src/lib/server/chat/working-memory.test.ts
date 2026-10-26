import { mkdtemp, mkdir, readFile, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: () => join(state.root, actual.currentUserId()) }
})
import { runWithUserContext } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { createWorkingMemoryLoader, readWorkingMemory, writeWorkingMemory } from "./working-memory"
import { workingMemoryTools } from "../tools/working-memory"

beforeEach(async () => {
	state.root = await mkdtemp(join(tmpdir(), "clara-working-memory-"))
	for (const user of ["alice", "bob"])
		runWithUserContext(user, () => {
			fixtureSession(chatStore(), "chat")
			fixtureSession(chatStore(), "other")
		})
})
afterEach(async () => {
	vi.restoreAllMocks()
	await rm(state.root, { recursive: true, force: true })
})

it("isolates notes by user/conversation inside each chat and rejects invalid IDs", async () => {
	await runWithUserContext("alice", () => writeWorkingMemory("chat", "Scene 1 accepted; asset: first; next: scene 2"))
	expect(await runWithUserContext("alice", () => readWorkingMemory("chat"))).toContain("Scene 1 accepted")
	expect(await runWithUserContext("bob", () => readWorkingMemory("chat"))).toBe("")
	expect(await runWithUserContext("alice", () => readWorkingMemory("other"))).toBe("")
	const path = runWithUserContext("alice", () => chatStore().path("chat"))
	expect(await readFile(path, "utf8")).toContain("asset: first")
	await expect(runWithUserContext("alice", () => writeWorkingMemory("../chat", "invalid"))).rejects.toThrow()
})

it("reloads ordinary conversational context without a goal and restores it after restart", async () => {
	await runWithUserContext("alice", async () => {
		const load = createWorkingMemoryLoader("chat")
		expect(await load()).toContain('"content":""')
		await writeWorkingMemory("chat", "Prefers concise replies; we are discussing garden plans")
		expect(await load()).toContain("garden plans")
		await writeWorkingMemory("chat", "Correction: olive tree, not pine; unfinished topic: a shaded bench")
		expect(await load()).toContain("unfinished topic: a shaded bench")
		const restarted = createWorkingMemoryLoader("chat")
		expect(await restarted()).toContain("unfinished topic: a shaded bench")
		await writeWorkingMemory("chat", "")
		expect(await load()).not.toContain("shaded bench")
	})
})

it("keeps the last readable note after a filesystem failure and continues when none was previously loaded", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	await runWithUserContext("alice", async () => {
		await writeWorkingMemory("chat", "Do not repeat scene 1; asset: saved-scene")
		const load = createWorkingMemoryLoader("chat")
		await load()
		const path = chatStore().path("chat")
		await rename(path, path + ".unavailable")
		await mkdir(path)
		expect(await load()).toContain("saved-scene")
		expect(await createWorkingMemoryLoader("chat")()).toContain('"content":""')
	})
})

it("bounds automatic context without changing the saved note and honors denied reads", async () => {
	await runWithUserContext("alice", async () => {
		const text = "😀scene completed; ".repeat(1000)
		await writeWorkingMemory("chat", text)
		const context = await createWorkingMemoryLoader("chat")(512)
		expect(context).toContain('"truncated":true')
		expect(context).toContain("continuation_offset")
		expect(context).not.toContain("�")
		expect(await readWorkingMemory("chat")).toBe(text)
		expect(
			await createWorkingMemoryLoader("chat", {
				profile: "chat",
				settings: {
					toolPermissions: {
						profiles: {
							chat: { default: "allow", tools: { conversation_memory_read: "deny" } },
						},
					},
				},
			})(),
		).toBe("")
	})
})

it("dedicated tools read, replace and clear only their active conversation; invalid input preserves the note", async () => {
	await runWithUserContext("alice", async () => {
		const write = workingMemoryTools.find((tool) => tool.name === "conversation_memory_write")!
		const read = workingMemoryTools.find((tool) => tool.name === "conversation_memory_read")!
		await expect(write.execute({ content: "remember" }, {})).rejects.toThrow("active chat session")
		await write.execute({ content: "old note" }, { sessionId: "chat" })
		await expect(write.execute({ content: {} }, { sessionId: "chat" })).rejects.toThrow()
		expect(await readWorkingMemory("chat")).toBe("old note")
		await write.execute({ content: "Next action: reuse asset-1", session_id: "other" }, { sessionId: "chat" })
		expect(await read.execute({}, { sessionId: "chat" })).toMatchObject({
			ok: true,
			text: "Next action: reuse asset-1",
		})
		expect(await readWorkingMemory("other")).toBe("")
		await expect(read.execute({ offset: -1 }, { sessionId: "chat" })).rejects.toThrow("offset")
		await write.execute({ content: "" }, { sessionId: "chat" })
		expect(await readWorkingMemory("chat")).toBe("")
	})
})
