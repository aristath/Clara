import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createSessionsDb } from "../core/user-db"
import { activateContextSummary, loadActiveContextSnapshot } from "./context-store"
import { GOAL_CONTEXT_PREFIX, GoalStore, goalContext } from "./goals"
import { ToolJobStore } from "../tools/jobs/store"
import type { ToolResult } from "../tools/types"

const mocks = vi.hoisted(() => ({ handle: null as unknown as ReturnType<typeof createSessionsDb> }))
vi.mock("../core/user-db", async (original) => ({
	...(await original<typeof import("../core/user-db")>()),
	getSessionsHandle: () => mocks.handle,
}))
let goals: GoalStore
let jobs: ToolJobStore
beforeEach(() => {
	mocks.handle = createSessionsDb(":memory:")
	for (const session of ["story", "other"]) mocks.handle.stmts.insertSession.run(session, session, 1, 1, null)
	goals = new GoalStore(mocks.handle.db)
	jobs = new ToolJobStore(mocks.handle.db)
})
afterEach(() => mocks.handle.db.close())
function summary(sessionId: string, content: string, mode: "semantic" | "reference_only" = "semantic") {
	const snapshot = loadActiveContextSnapshot(sessionId, mocks.handle.db)
	const source = Number(
		mocks.handle.stmts.insertMessage.run(sessionId, "user", "Continue the story", 1).lastInsertRowid,
	)
	return activateContextSummary(
		{
			sessionId,
			expectedSnapshotId: snapshot.snapshotId,
			content,
			mode,
			sourceMessageIds: [...snapshot.messages.map((message) => message.id), source],
			retainedMessageIds: [],
		},
		mocks.handle.db,
	)
}
function context(sessionId = "story", visibleMessages: Parameters<typeof goalContext>[1] = []) {
	const text = goalContext(sessionId, visibleMessages)!
	return JSON.parse(text.slice(GOAL_CONTEXT_PREFIX.length).split("\n")[0]) as {
		progress: string
		continuity_summary?: { message_id: number; text: string }
		jobs: { id: string; result_id: string }[]
		completed_outputs: {
			job_id: string
			result_id: string
			path: string | null
			asset_ids: string[]
			artifacts: { id: string; path: string; url: string }[]
		}[]
	}
}
function job(
	goalId: string,
	name: string,
	result: ToolResult,
	sessionId = "story",
	status: "succeeded" | "failed" = "succeeded",
) {
	const saved = jobs.create({
		name,
		args: { filename: "panel.png", path: "/tmp/story.json" },
		callId: crypto.randomUUID(),
		mode: "async",
		owner: { userId: "test", sessionId, goalId, runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	jobs.finish(saved.id, status, result)
	return saved
}

it("automatically preserves the last useful summary across reference-only compactions without a goal update", () => {
	const useful = summary("story", "Plan: three panels. Panel one is finished; animate panel two next.")
	const goal = goals.create("story", "Make a story", "Deliver three verified panels")
	summary("story", "Use read_chat_messages to retrieve prior history", "reference_only")
	summary("other", "Private unrelated task")
	expect(context().continuity_summary).toEqual({
		message_id: useful.summaryMessageId,
		text: "Plan: three panels. Panel one is finished; animate panel two next.",
	})
	expect(goals.get("story")).toEqual(goal)
	expect(context().progress).toBe("")
	// Refreshing a previously injected goal note must not count as visible history.
	const previous = goalContext("story")!
	expect(context("story", [{ role: "system", content: previous }]).continuity_summary?.message_id).toBe(
		useful.summaryMessageId,
	)
	const newer = summary("story", "Panel two finished; make panel three next.")
	expect(context().continuity_summary?.message_id).toBe(newer.summaryMessageId)
	expect(
		context("story", [{ role: "assistant", content: "Panel two finished; make panel three next." }])
			.continuity_summary,
	).toBeUndefined()
	goals.complete("story", goal.id, "Three verified panels")
	expect(goalContext("story")).toBeNull()
	expect(goalContext("other")).toBeNull()
})

it("retains completed asset and file references when newer bookkeeping jobs displace recent jobs", () => {
	const goal = goals.create("story", "Make a story", "Deliver three panels")
	const image = job(goal.id, "generate_image", {
		ok: true,
		text: "Made panel",
		attachments: [{ assetId: "panel-one", alt: "Panel one" }],
		artifacts: [{ type: "image", id: "panel-one", path: "/tmp/panel.png", url: "/api/media/panel-one" }],
	})
	const file = job(goal.id, "write_file", { ok: true, text: "Saved manifest" })
	job(
		goal.id,
		"generate_image",
		{ ok: false, text: "Failed", attachments: [{ assetId: "failed-panel", alt: "Failed" }] },
		"story",
		"failed",
	)
	job(
		goal.id,
		"generate_image",
		{ ok: true, text: "Other session", attachments: [{ assetId: "private-panel", alt: "Other" }] },
		"other",
	)
	job("another-goal", "generate_image", {
		ok: true,
		text: "Other goal",
		attachments: [{ assetId: "other-panel", alt: "Other" }],
	})
	for (let i = 0; i < 15; i++) job(goal.id, "set_status", { ok: true, text: "Working" })
	const saved = context()
	expect(saved.jobs).toHaveLength(12)
	expect(saved.jobs.map((entry) => entry.id)).not.toContain(image.id)
	expect(saved.completed_outputs).toEqual([
		expect.objectContaining({
			job_id: image.id,
			result_id: `job:${image.id}:result`,
			asset_ids: ["panel-one"],
			artifacts: [{ id: "panel-one", path: "/tmp/panel.png", url: "/api/media/panel-one" }],
		}),
		expect.objectContaining({ job_id: file.id, path: "/tmp/story.json", result_id: `job:${file.id}:result` }),
	])
})

it("bounds output references while retaining full canonical job results", () => {
	const goal = goals.create("story", "Make a story", "Deliver panels")
	let latest = ""
	for (let i = 0; i < 15; i++) {
		latest = job(goal.id, "generate_image", {
			ok: true,
			text: "large result".repeat(1000),
			attachments: Array.from({ length: 20 }, (_, n) => ({ assetId: `${n}-${"x".repeat(400)}`, alt: "Panel" })),
			artifacts: Array.from({ length: 20 }, () => ({ type: "image", path: "/" + "x".repeat(1000) })),
		}).id
	}
	const outputs = context().completed_outputs
	expect(outputs).toHaveLength(12)
	expect(outputs.at(-1)?.job_id).toBe(latest)
	for (const output of outputs) {
		expect(output.asset_ids).toHaveLength(8)
		expect(output.asset_ids[0]).toHaveLength(200)
		expect(output.artifacts).toHaveLength(8)
		expect(output.artifacts[0].path).toHaveLength(512)
	}
	expect(jobs.get(latest)?.result?.attachments).toHaveLength(20)
})
