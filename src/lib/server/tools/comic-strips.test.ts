import { getToolJobStore } from "./jobs/runtime-store"
import { chatStore } from "../chat/file-store"
import { fixtureSession, resetTestChatFiles } from "../chat/file-test-support"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createUserStateDb } from "../core/user-db"
import { ToolJobStore } from "./jobs/store"
import { ComicStore } from "./comic-strips/store"
import { comicStripTools, validateComicRequest } from "./comic-strips"

const state = vi.hoisted(() => ({
	handle: null as unknown as ReturnType<typeof createUserStateDb>,
	jobs: null as unknown as ToolJobStore,
	dispatch: vi.fn(),
}))
vi.mock("../core/user-db", async (original) => ({
	...(await original<typeof import("../core/user-db")>()),
	getUserStateHandle: () => state.handle,
}))
vi.mock("../core/users", async (original) => ({
	...(await original<typeof import("../core/users")>()),
	currentUserId: () => "test",
}))
vi.mock("../core/workspace", () => ({ defaultWorkspace: () => "/tmp" }))
vi.mock("../chat/assets", () => ({ getAsset: (id: string) => (id === "owned" ? { id } : null) }))
vi.mock("./jobs/service", () => ({
	getToolJobExecutor: () => ({ store: state.jobs }),
	dispatchToolJob: state.dispatch,
}))
beforeEach(() => {
	state.handle = createUserStateDb(":memory:")
	resetTestChatFiles(chatStore())
	fixtureSession(chatStore(), "chat", "Chat", 1, 1, null)
	state.jobs = getToolJobStore()
	state.dispatch.mockReset().mockResolvedValue({ ok: true, text: "Queued" })
})
afterEach(() => state.handle.db.close())
function job() {
	return state.jobs.create({
		name: "generate_comic_strip",
		args: { story: "Draw Clara walking" },
		callId: crypto.randomUUID(),
		mode: "async",
		owner: { userId: "test", sessionId: "chat", runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
}
it("accepts plain story input and admits a durable story job without conversation bookkeeping", async () => {
	const tool = comicStripTools.find((t) => t.name === "generate_comic_strip")!
	expect(tool.definition.type).toBe("function")
	if (tool.definition.type !== "function") throw new Error("Expected function")
	expect(tool.definition.function.parameters?.required).toEqual(["story"])
	const args = { story: "1. Clara walks.\n2. A close-up of the door.", asset_ids: ["owned"] }
	await tool.execute(args, { sessionId: "chat" })
	expect(() => validateComicRequest({ story: "Hi", asset_ids: ["foreign"] })).toThrow(/does not belong/)
})
it("returns failed-strip details as successful inspection and blocks repairs of unknown accepted work", async () => {
	const root = job()
	const strips = new ComicStore(state.jobs)
	const record = strips.create(root.id, {
		version: 2,
		request: { story: "Draw Clara walking" },
		phase: "reviewing",
		plan: { title: "Story", characters: [], scenes: [] },
		tasks: [],
		scenes: [],
		completed_tasks: [],
		reviews: {},
	})
	record.status = "failed"
	record.error = "Wrong composition"
	strips.save(record)
	state.jobs.finish(root.id, "failed", { ok: false, text: "Wrong composition" })
	const result = await comicStripTools.find((t) => t.name === "comic_strip_get")!.execute({ strip_id: root.id })
	if (typeof result === "string") throw new Error("Expected structured inspection")
	expect(result.ok).toBe(true)
	expect(result.data?.failure_reason).toBe("Wrong composition")
	expect(result.data?.error).toBeUndefined()
	const child = state.jobs.create({
		name: "generate_image",
		args: {},
		callId: "image",
		mode: "async",
		owner: { ...root.owner, parentJobId: root.id },
		resources: [],
		dependencies: [],
	})
	state.jobs.finish(child.id, "unknown", { ok: false, text: "Accepted outcome unknown" })
	expect(() => validateComicRequest({ story: "Draw Clara walking", reuse_from: root.id })).toThrow(
		/unknown source jobs/,
	)
})
