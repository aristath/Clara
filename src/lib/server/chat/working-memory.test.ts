import { mkdir, readFile, rename, rm } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ prefix: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return {
		...actual,
		runWithUserContext: <T>(userId: string, fn: () => T) =>
			actual.runWithUserContext(userId.startsWith(state.prefix) ? userId : state.prefix + userId, fn),
	}
})
import { runWithUserContext, userDataDir } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { createWorkingMemoryLoader, readWorkingMemory, writeWorkingMemory } from "./working-memory"
import { testTool, settleTestTools } from "../tools/native-tool-test-support"

beforeEach(() => {
	state.prefix = "working-memory-" + randomUUID().slice(0, 8) + "-"
	for (const user of ["user-1", "user-2"])
		runWithUserContext(user, () => {
			fixtureSession(chatStore(), "chat")
			fixtureSession(chatStore(), "other")
		})
})
afterEach(async () => {
	vi.restoreAllMocks()
	try {
		await settleTestTools()
	} finally {
		await Promise.all(
			["user-1", "user-2"].map((user) =>
				rm(
					runWithUserContext(user, () => userDataDir()),
					{ recursive: true, force: true },
				),
			),
		)
	}
})

it("isolates notes by user/conversation inside each chat and rejects invalid IDs", async () => {
	await runWithUserContext("user-1", () => writeWorkingMemory("chat", "Scene 1 accepted; asset: first; next: scene 2"))
	expect(await runWithUserContext("user-1", () => readWorkingMemory("chat"))).toContain("Scene 1 accepted")
	expect(await runWithUserContext("user-2", () => readWorkingMemory("chat"))).toBe("")
	expect(await runWithUserContext("user-1", () => readWorkingMemory("other"))).toBe("")
	const path = runWithUserContext("user-1", () => chatStore().path("chat"))
	expect(await readFile(path, "utf8")).toContain("asset: first")
	await expect(runWithUserContext("user-1", () => writeWorkingMemory("../chat", "invalid"))).rejects.toThrow()
})

it("reloads ordinary conversational context without a goal and restores it after restart", async () => {
	await runWithUserContext("user-1", async () => {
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
	await runWithUserContext("user-1", async () => {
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
	await runWithUserContext("user-1", async () => {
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
	await runWithUserContext("user-1", async () => {
		const write = testTool("conversation_memory_write")
		const read = testTool("conversation_memory_read")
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
