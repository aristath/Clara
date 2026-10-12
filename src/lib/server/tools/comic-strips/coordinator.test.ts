import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { ComicCoordinator, type ComicBackend } from "./coordinator"
import { parseComicPlan, type ComicPlan } from "./spec"
import type { ComicRecord, ComicTask } from "./store"
import { ToolJobStore } from "../jobs/store"
import { ToolJobExecutor } from "../jobs/executor"
import { externalJobs } from "../jobs/outcome"
import { isCoordinatorTool } from "../workflows/spec"
import { resolveExecutionMode, executionResources } from "../execution-policy"

const databases: Database.Database[] = []
const dirs: string[] = []
const signal = new AbortController().signal
const plan = {
	title: "A quiet afternoon",
	scenes: [
		{ id: "one", type: "picture", prompt: "Clara watches the garden", narration: { text: "It was quiet." } },
		{ id: "two", type: "animation", prompt: "A butterfly lands", include_audio: false },
	],
}
function setup(path = ":memory:") {
	const db = new Database(path)
	databases.push(db)
	const jobs = new ToolJobStore(db)
	const backend: ComicBackend = {
		compile: vi.fn((recipe: ComicPlan) =>
			Promise.resolve({
				plan: recipe,
				completed_tasks: [],
				tasks: recipe.scenes.flatMap((scene) => [
					{
						scene_id: scene.id,
						role: "visual" as const,
						tool: scene.type === "picture" ? "generate_image" : "generate_video",
						args: { prompt: scene.prompt },
						references: scene.references,
					},
					...(scene.narration
						? [
								{
									scene_id: scene.id,
									role: "narration" as const,
									tool: "generate_speech",
									args: { text: scene.narration.text },
								},
							]
						: []),
				]),
				scenes: recipe.scenes.map((scene) => ({
					id: scene.id,
					type: scene.type,
					advance: "media_end" as const,
				})),
			}),
		),
		resolve: vi.fn((_record: ComicRecord, task: ComicTask) => Promise.resolve(task.args)),
		inspect: vi.fn((id: string, kind: "picture" | "animation" | "narration") =>
			Promise.resolve({
				asset_id: id,
				...(kind === "narration"
					? { duration_seconds: 5 }
					: kind === "animation"
						? { duration_seconds: 1, include_audio: false }
						: {}),
			}),
		),
		publish: vi.fn((record: ComicRecord) =>
			Promise.resolve({
				ok: true,
				text: "published",
				data: { comic_strip_id: record.id, manifest: record.scenes },
			}),
		),
	}
	const coordinator = new ComicCoordinator(jobs, backend)
	return { db, jobs, backend, coordinator }
}
function root(jobs: ToolJobStore, args: Record<string, unknown> = plan) {
	return jobs.create({
		name: "generate_comic_strip",
		args,
		callId: "strip",
		mode: "async",
		owner: { userId: "user-1", sessionId: "chat", messageId: 3, runId: "run", profile: "chat", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
}
function succeed(jobs: ToolJobStore, id: string, assetId: string) {
	jobs.finish(id, "succeeded", { ok: true, text: "generated", attachments: [{ assetId }] })
}
afterEach(() => {
	for (const db of databases.splice(0)) if (db.open) db.close()
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
it("queues typed child jobs without holding the GPU or delivering individual attachments", async () => {
	const { jobs, coordinator } = setup()
	const job = root(jobs)
	await coordinator.start(job)
	await coordinator.poll(job, signal)
	const child = jobs.children(job.id)[0]
	expect(resolveExecutionMode("generate_comic_strip", {}, {})).toBe("async")
	expect(executionResources("generate_comic_strip", {}, "user-1")).toEqual([])
	expect(isCoordinatorTool(job.name)).toBe(true)
	expect(child.resources).toEqual(["host:gpu-b60"])
	expect(child.owner).toMatchObject({ sessionId: "chat", parentJobId: job.id, profile: "chat" })
	expect(child.owner.messageId).toBeUndefined()
	expect(child.mode).toBe("wait")
})
it("retains finished images through a database restart and extends scene timing for narration", async () => {
	const dir = mkdtempSync(join(tmpdir(), "comic-restart-"))
	dirs.push(dir)
	const path = join(dir, "jobs.sqlite")
	const first = setup(path)
	const job = root(first.jobs)
	await first.coordinator.start(job)
	await first.coordinator.poll(job, signal)
	succeed(first.jobs, first.jobs.children(job.id)[0].id, "picture")
	await first.coordinator.poll(job, signal)
	first.db.close()
	const second = setup(path)
	await second.coordinator.start(job)
	expect(second.backend.compile).not.toHaveBeenCalled()
	await second.coordinator.poll(job, signal)
	expect(second.jobs.children(job.id)).toHaveLength(2)
	succeed(second.jobs, second.jobs.children(job.id)[1].id, "narration")
	await second.coordinator.poll(job, signal)
	succeed(second.jobs, second.jobs.children(job.id)[2].id, "animation")
	const result = await second.coordinator.poll(job, signal)
	expect(result?.ok).toBe(true)
	expect(second.coordinator.strips.get(job.id)?.scenes).toEqual([
		{
			id: "one",
			type: "picture",
			advance: "media_end",
			asset_id: "picture",
			narration_asset_id: "narration",
			duration_seconds: 5,
		},
		{
			id: "two",
			type: "animation",
			advance: "media_end",
			asset_id: "animation",
			duration_seconds: 1,
			include_audio: false,
		},
	])
	expect(second.jobs.children(job.id)).toHaveLength(3)
})
it.each(["failed", "unknown"] as const)("preserves partial output and never repeats a %s child", async (status) => {
	const { jobs, coordinator } = setup()
	const job = root(jobs)
	await coordinator.start(job)
	await coordinator.poll(job, signal)
	succeed(jobs, jobs.children(job.id)[0].id, "picture")
	await coordinator.poll(job, signal)
	jobs.finish(jobs.children(job.id)[1].id, status, { ok: false, text: "interrupted" })
	const result = await coordinator.poll(job, signal)
	expect(result).toMatchObject({
		ok: false,
		data: { outcomeUnknown: status === "unknown", scenes: [{ asset_id: "picture" }, {}] },
	})
	await coordinator.poll(job, signal)
	expect(jobs.children(job.id)).toHaveLength(2)
})
it("cancellation waits for its accepted children before reporting completion", async () => {
	const { jobs, coordinator } = setup()
	const job = root(jobs)
	await coordinator.start(job)
	await coordinator.poll(job, signal)
	const cancelled = { ...job, cancelRequested: true }
	expect(await coordinator.poll(cancelled, signal)).toBeNull()
	jobs.finish(jobs.children(job.id)[0].id, "cancelled", { ok: false, text: "cancelled" })
	expect(await coordinator.poll(cancelled, signal)).toMatchObject({ ok: false, data: { cancelled: true } })
	expect(jobs.children(job.id)).toHaveLength(1)
})
it("waits for an earlier output and persists resolved inputs before admission, including across a restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "comic-references-restart-"))
	dirs.push(dir)
	const path = join(dir, "jobs.sqlite")
	const first = setup(path)
	const job = root(first.jobs, {
		title: "Continuity",
		scenes: [
			{ id: "one", type: "picture", prompt: "garden" },
			{
				id: "two",
				type: "animation",
				prompt: "lift glass",
				references: [{ scene_id: "one", purpose: "Same garden" }],
			},
		],
	})
	await first.coordinator.start(job)
	await first.coordinator.poll(job, signal)
	await first.coordinator.poll(job, signal)
	expect(first.backend.resolve).not.toHaveBeenCalled()
	expect(first.jobs.children(job.id)).toHaveLength(1)
	succeed(first.jobs, first.jobs.children(job.id)[0].id, "garden-image")
	const shutdown = new AbortController()
	vi.mocked(first.backend.resolve).mockImplementationOnce((record, task) => {
		expect(record.scenes[0].asset_id).toBe("garden-image")
		shutdown.abort()
		return Promise.resolve({ ...task.args, reference_images: ["garden-image"] })
	})
	await expect(first.coordinator.poll(job, shutdown.signal)).rejects.toThrow()
	expect(first.coordinator.strips.get(job.id)?.tasks[1]).toMatchObject({
		references_resolved: true,
		args: { reference_images: ["garden-image"] },
	})
	expect(first.jobs.children(job.id)).toHaveLength(1)
	first.db.close()
	const second = setup(path)
	await second.coordinator.start(job)
	await second.coordinator.poll(job, signal)
	expect(second.backend.resolve).not.toHaveBeenCalled()
	expect(second.backend.compile).not.toHaveBeenCalled()
	expect(second.jobs.children(job.id)[1].args.reference_images).toEqual(["garden-image"])
	await second.coordinator.poll(job, signal)
	expect(second.jobs.children(job.id)).toHaveLength(2)
})
it.each(["failed", "unknown"] as const)(
	"does not resolve or generate dependent scenes after a %s reference source",
	async (status) => {
		const { jobs, coordinator, backend } = setup()
		const job = root(jobs, {
			title: "Continuity",
			scenes: [
				{ id: "one", type: "picture", prompt: "garden" },
				{ id: "two", type: "picture", prompt: "same garden", references: [{ scene_id: "one" }] },
			],
		})
		await coordinator.start(job)
		await coordinator.poll(job, signal)
		jobs.finish(jobs.children(job.id)[0].id, status, { ok: false, text: "interrupted" })
		await coordinator.poll(job, signal)
		expect(backend.resolve).not.toHaveBeenCalled()
		expect(jobs.children(job.id)).toHaveLength(1)
	},
)
it("executes a strip with a single GPU worker slot and one final delivery", async () => {
	const { jobs, coordinator } = setup()
	const job = root(jobs, { title: "Single panel", scenes: [{ id: "one", type: "picture", prompt: "garden" }] })
	const delivered: string[] = []
	const executor = new ToolJobExecutor(
		jobs,
		{
			isCoordinator: (j) => isCoordinatorTool(j.name),
			execute: (j) =>
				j.name === "generate_comic_strip"
					? coordinator.start(j)
					: Promise.resolve({ ok: true, text: "picture", attachments: [{ assetId: "picture" }] }),
			track: externalJobs,
			poll: (j, s) => coordinator.poll(j, s),
			deliver: (j) => {
				if (j.owner.messageId) delivered.push(j.id)
				return Promise.resolve()
			},
		},
		1,
	)
	const completed = await executor.wait(job.id, undefined, 5000)
	expect(completed.status).toBe("succeeded")
	expect(delivered).toEqual([job.id])
	await executor.shutdown()
})
it.each([
	{ title: "", scenes: [] },
	{ title: "x", scenes: [{ id: "one", type: "picture", prompt: "x", asset_id: "x" }] },
	{ title: "x", scenes: [{ id: "one", type: "picture", prompt: "x", character: "missing" }] },
	{ title: "x", scenes: [{ id: "one", type: "animation", prompt: "x", duration_seconds: 1.1 }] },
	{ title: "x", scenes: [{ id: "one", type: "picture", prompt: "x", include_audio: false }] },
	{
		title: "x",
		scenes: [
			{ id: "one", type: "picture", prompt: "x" },
			{ id: "one", type: "picture", prompt: "x" },
		],
	},
])("rejects an invalid plan before admitting media jobs", (args) => expect(() => parseComicPlan(args)).toThrow())
