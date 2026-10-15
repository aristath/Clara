import { getToolJobStore } from "./jobs/runtime-store"
import { resetTestChatFiles } from "../chat/file-test-support"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { GoalStore } from "../chat/goals"
import { createRunToolExposure } from "../chat/tool-exposure"
import { ToolJobStore } from "./jobs/store"
import { goalTools } from "./goals"
type Handle = ReturnType<typeof import("../core/user-db").createUserStateDb>
const mocks = vi.hoisted(() => ({
	handle: null as unknown as Handle,
	start: vi.fn(),
	dispatch: vi.fn(),
	cancel: vi.fn(),
}))
vi.mock("../core/user-db", async (original) => ({
	...(await original<typeof import("../core/user-db")>()),
	getUserStateHandle: () => mocks.handle,
}))
vi.mock("../chat/message-queue", () => ({ startChatMessageQueue: mocks.start }))
vi.mock("./jobs/service", () => ({
	dispatchToolJob: mocks.dispatch,
	getToolJobExecutor: () => ({ cancel: mocks.cancel, store: getToolJobStore() }),
}))
beforeEach(async () => {
	resetTestChatFiles(chatStore())
	vi.clearAllMocks()
	const { createUserStateDb } = await import("../core/user-db")
	mocks.handle = createUserStateDb(":memory:")
	fixtureSession(chatStore(), "chat", "Chat", 1, 1, null)
	mocks.dispatch.mockImplementation((input: Parameters<ToolJobStore["create"]>[0]) => {
		const job = getToolJobStore().create(input)
		return Promise.resolve({ ok: true, text: "Accepted", data: { job_id: job.id } })
	})
	mocks.cancel.mockResolvedValue({ status: "cancelled" })
})
afterEach(() => mocks.handle.db.close())
const owner = { runId: "run", sessionId: "chat", workspace: "/tmp", continuation: { agentId: "story" } }
function exposure(denied = false) {
	return createRunToolExposure({
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		mcpServers: [],
		toolContext: { sessionId: "chat" },
		permissionScope: {
			profile: "chat",
			settings: {
				toolPermissions: {
					profiles: {
						chat: {
							default: "allow",
							common: ["generate_image"],
							tools: denied ? { goal_create: "deny" } : {},
						},
					},
				},
			},
		},
	})
}
function names(value: ReturnType<typeof exposure>) {
	return value.visibleTools().flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
}

it("exposes immediate goal controls, links accepted work, and preserves restart-safe ownership", async () => {
	const tools = exposure()
	expect(names(tools)).toEqual(expect.arrayContaining(["goal_create", "goal_update", "goal_complete"]))
	await tools.dispatch!(
		"goal_create",
		{ objective: "Build a story", done_when: "Verified manifest" },
		"create",
		owner,
	)
	const store = new GoalStore(getToolJobStore())
	const goal = store.get("chat")!
	expect(goal.continuation).toEqual(owner.continuation)
	expect(mocks.dispatch).not.toHaveBeenCalled()
	expect(mocks.start).toHaveBeenCalledOnce()
	await tools.dispatch!("generate_image", { prompt: "garden" }, "image", owner)
	expect(store.jobs("chat")).toHaveLength(1)
	expect(mocks.dispatch).toHaveBeenCalledWith(
		expect.objectContaining({ owner: expect.objectContaining({ goalId: goal.id, sessionId: "chat" }) as unknown }),
	)
	await tools.dispatch!(
		"goal_update",
		{ goal_id: goal.id, status: "paused", progress: "User asked to pause" },
		"pause",
		owner,
	)
	await expect(tools.dispatch!("generate_image", { prompt: "another" }, "image2", owner)).rejects.toThrow(/paused/)
	await tools.dispatch!("goal_update", { goal_id: goal.id, status: "active" }, "resume", owner)
	await tools.dispatch!(
		"goal_update",
		{ goal_id: goal.id, status: "cancelled", progress: "User cancelled" },
		"cancel",
		owner,
	)
	expect(mocks.cancel).toHaveBeenCalledWith(store.jobs("chat")[0].id)
	expect(store.get("chat")?.status).toBe("cancelled")
})

it("starts new goal work instead of replaying an older goal's identical generation", async () => {
	const tools = exposure()
	const goals = new GoalStore(getToolJobStore())
	const first = goals.create("chat", "First image", "Verified image")
	await tools.dispatch!("generate_image", { prompt: "garden" }, "first-image", owner)
	const jobs = getToolJobStore()
	const old = goals.jobs("chat")[0]
	jobs.finish(old.id, "succeeded", { ok: true, text: "old.png" })
	goals.complete("chat", first.id, "Verified old.png")
	const next = goals.create("chat", "Another image", "A new verified image")
	await tools.dispatch!("generate_image", { prompt: "garden" }, "next-image", { ...owner, recoveryJobIds: [old.id] })
	expect(mocks.dispatch).toHaveBeenCalledTimes(2)
	expect(goals.jobs("chat")).toHaveLength(1)
	expect(jobs.get(goals.jobs("chat")[0].id)?.owner.goalId).toBe(next.id)
	expect(goals.jobs("chat")[0].id).not.toBe(old.id)
})

it.each(["failed", "cancelled", "unknown"] as const)(
	"allows a replacement for an inspected/resolved %s job",
	async (status) => {
		const tools = exposure()
		const goals = new GoalStore(getToolJobStore())
		const goal = goals.create("chat", "Image", "Verified image")
		await tools.dispatch!("generate_image", { prompt: "garden" }, "original-image", owner)
		const old = goals.jobs("chat")[0]
		getToolJobStore().finish(old.id, status, { ok: false, text: "Original outcome" })
		const recovery = { ...owner, recoveryJobIds: [old.id] }
		const protectedResult = await tools.dispatch!("generate_image", { prompt: "garden" }, "inspect-first", recovery)
		expect(typeof protectedResult === "string" ? protectedResult : protectedResult.ok).toBe(false)
		expect(mocks.dispatch).toHaveBeenCalledOnce()
		goals.update("chat", goal.id, {
			progress: "Inspected the outcome; a replacement is required",
			resolved_job_ids: [old.id],
		})
		await tools.dispatch!("generate_image", { prompt: "garden" }, "replacement-image", recovery)
		expect(mocks.dispatch).toHaveBeenCalledTimes(2)
		expect(goals.jobs("chat")).toHaveLength(2)
	},
)

it("respects permissions and cannot defer bookkeeping behind a GPU job", async () => {
	const denied = exposure(true)
	expect(names(denied)).not.toContain("goal_create")
	await expect(
		denied.dispatch!("goal_create", { objective: "Task", done_when: "Done" }, "create", owner),
	).rejects.toThrow()
	const tools = exposure()
	for (const _execution of [{ mode: "async" }, { depends_on: ["gpu-job"] }])
		await expect(
			tools.dispatch!("goal_create", { objective: "Task", done_when: "Done", _execution }, "create", owner),
		).rejects.toThrow(/immediate/)
	expect(mocks.dispatch).not.toHaveBeenCalled()
	expect(new GoalStore(getToolJobStore()).get("chat")).toBeNull()
})

it("rejects invalid control input and tools without a persistent session", async () => {
	const create = goalTools.find((tool) => tool.name === "goal_create")!
	await expect(create.execute({ objective: "Task", done_when: "Done" })).rejects.toThrow(/persistent/)
	await expect(create.execute({ objective: " ", done_when: "Done" }, { sessionId: "chat" })).rejects.toThrow()
	await create.execute({ objective: "Task", done_when: "Done" }, { sessionId: "chat" })
	const goal = new GoalStore(getToolJobStore()).get("chat")!
	const update = goalTools.find((tool) => tool.name === "goal_update")!
	await expect(update.execute({ goal_id: goal.id, status: ["active"] }, { sessionId: "chat" })).rejects.toThrow(
		/Invalid/,
	)
	await expect(update.execute({ goal_id: goal.id, status: "paused" }, { sessionId: "chat" })).rejects.toThrow(
		/Describe/,
	)
	await expect(
		update.execute({ goal_id: goal.id, progress: "a".repeat(4001) }, { sessionId: "chat" }),
	).rejects.toThrow(/exceeds/)
})
