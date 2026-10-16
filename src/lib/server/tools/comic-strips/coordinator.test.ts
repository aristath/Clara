import { testJobStore } from "../jobs/test-support"
import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { ComicCoordinator, type ComicBackend } from "./coordinator"
import { parseComicRequest, parseComicPlan, numberedSceneCount, type ComicPlan } from "./spec"
import { ToolJobStore } from "../jobs/store"
import type { ComicRecord, ComicTask } from "./store"
import type { ToolResult } from "../types"

const databases: Database.Database[] = []
const folders: string[] = []
const signal = new AbortController().signal
const recipe = {
	title: "A garden story",
	style: "Anime illustration",
	characters: [],
	scenes: [
		{ id: "one", type: "picture", prompt: "Clara holds a glass", character: "clara" },
		{
			id: "two",
			type: "animation",
			prompt: "She raises the glass",
			character: "clara",
			references: [{ scene_id: "one", purpose: "same garden and clothing" }],
			include_audio: true,
			narration: { text: "A quiet afternoon." },
		},
	],
}
function setup(path = ":memory:") {
	const db = new Database(path)
	databases.push(db)
	const jobs = testJobStore(path)
	const backend: ComicBackend = {
		compile: vi.fn((plan: ComicPlan) =>
			Promise.resolve({
				plan,
				scenes: plan.scenes.map((scene) => ({
					id: scene.id,
					type: scene.type,
					asset_id: scene.asset_id,
					advance: "media_end" as const,
				})),
				tasks: plan.scenes.flatMap((scene) => [
					...(scene.asset_id
						? []
						: [
								{
									scene_id: scene.id,
									role: "visual" as const,
									tool: scene.type === "picture" ? "generate_image" : "generate_video",
									args: { prompt: scene.prompt },
									references: scene.references,
								},
							]),
					...(scene.narration?.text
						? [
								{
									scene_id: scene.id,
									role: "narration" as const,
									tool: "generate_higgs_speech",
									args: { text: scene.narration.text },
								},
							]
						: []),
				]),
				completed_tasks: [],
			}),
		),
		resolve: vi.fn((record: ComicRecord, task: ComicTask) => {
			const source = record.scenes.find((scene) => scene.id === task.references![0].scene_id)!
			expect(record.reviews?.[source.id]?.accepted).toBe(true)
			return Promise.resolve({ ...task.args, reference_images: [source.asset_id] })
		}),
		inspect: vi.fn((id: string, kind: "picture" | "animation" | "narration") =>
			Promise.resolve({
				asset_id: id,
				...(kind === "animation"
					? { duration_seconds: 4, include_audio: true }
					: kind === "narration"
						? { duration_seconds: 6 }
						: {}),
			}),
		),
		publish: vi.fn(() =>
			Promise.resolve({
				ok: true,
				text: "Published story",
				artifacts: [{ type: "comic_strip", id: "manifest" }],
			}),
		),
	}
	return { jobs, db, backend, coordinator: new ComicCoordinator(jobs, backend) }
}
function root(
	jobs: ToolJobStore,
	args: Record<string, unknown> = { story: "1. Clara holds a glass.\n2. She raises the glass, narrated." },
) {
	return jobs.create({
		name: "generate_comic_strip",
		args,
		callId: "story",
		mode: "async",
		owner: { userId: "test", sessionId: "chat", goalId: "goal", runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
}
function done(jobs: ToolJobStore, id: string, result: ToolResult) {
	jobs.finish(id, "succeeded", result)
}
async function plan(
	state: ReturnType<typeof setup>,
	job: ReturnType<typeof root>,
	value: Record<string, unknown> = recipe,
) {
	await state.coordinator.start(job)
	await state.coordinator.poll(job, signal)
	const planner = state.jobs.children(job.id)[0]
	expect(planner.name).toBe("comic_story_plan")
	done(state.jobs, planner.id, { ok: true, text: "Plan", data: { plan: value } })
	await state.coordinator.poll(job, signal)
}
function latest(jobs: ToolJobStore, id: string) {
	return jobs.children(id).at(-1)!
}
function review(jobs: ToolJobStore, id: string, accepted = true) {
	done(jobs, id, {
		ok: true,
		text: "Verdict",
		data: {
			review: accepted
				? { accepted: true, reason: "The single scene matches" }
				: {
						accepted: false,
						reason: "Multiple panels; the portrait overwhelms the hand close-up",
						retry_prompt:
							"ONE full-frame close-up of the hand opening the door. No face, panels or unrelated scenes.",
						characters: [],
						drop_references: ["one"],
					},
		},
	})
}
afterEach(() => {
	for (const db of databases.splice(0)) if (db.open) db.close()
	for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true })
})

it("plans once and never starts the next scene before a native visual verdict accepts the candidate", async () => {
	const state = setup(),
		job = root(state.jobs)
	await plan(state, job)
	const visual = latest(state.jobs, job.id)
	expect(visual.name).toBe("generate_image")
	expect(visual.owner.goalId).toBe("goal")
	done(state.jobs, visual.id, { ok: true, text: "Image", attachments: [{ assetId: "first-image" }] })
	await state.coordinator.poll(job, signal)
	const critic = latest(state.jobs, job.id)
	expect(critic.name).toBe("comic_scene_review")
	expect(critic.args.asset_id).toBe("first-image")
	await state.coordinator.poll(job, signal)
	expect(latest(state.jobs, job.id).id).toBe(critic.id)
	expect(state.backend.resolve).not.toHaveBeenCalled()
	expect(state.backend.publish).not.toHaveBeenCalled()
	review(state.jobs, critic.id)
	await state.coordinator.poll(job, signal)
	const video = latest(state.jobs, job.id)
	expect(video.name).toBe("generate_video")
	expect(video.args.reference_images).toEqual(["first-image"])
	done(state.jobs, video.id, { ok: true, text: "Video", attachments: [{ assetId: "video" }] })
	await state.coordinator.poll(job, signal)
	review(state.jobs, latest(state.jobs, job.id).id)
	await state.coordinator.poll(job, signal)
	const speech = latest(state.jobs, job.id)
	expect(speech.name).toBe("generate_higgs_speech")
	done(state.jobs, speech.id, { ok: true, text: "Narration", attachments: [{ assetId: "voice" }] })
	expect((await state.coordinator.poll(job, signal))?.ok).toBe(true)
	expect(state.coordinator.strips.get(job.id)?.scenes[1]).toMatchObject({
		asset_id: "video",
		narration_asset_id: "voice",
		duration_seconds: 6,
		include_audio: true,
	})
	expect(state.backend.publish).toHaveBeenCalledOnce()
})
it("retains rejected candidates, corrects the current scene and refuses to propagate bad references", async () => {
	const state = setup(),
		job = root(state.jobs)
	await plan(state, job)
	done(state.jobs, latest(state.jobs, job.id).id, {
		ok: true,
		text: "Collage",
		attachments: [{ assetId: "bad-collage" }],
	})
	await state.coordinator.poll(job, signal)
	review(state.jobs, latest(state.jobs, job.id).id, false)
	await state.coordinator.poll(job, signal)
	expect(state.coordinator.strips.get(job.id)?.reviews?.one).toMatchObject({
		accepted: false,
		asset_id: "bad-collage",
	})
	expect(state.backend.resolve).not.toHaveBeenCalled()
	expect(state.backend.publish).not.toHaveBeenCalled()
	await state.coordinator.poll(job, signal)
	const retry = latest(state.jobs, job.id)
	expect(retry.callId).toBe("scene:one:visual:2")
	expect(retry.args.prompt).toContain("ONE full-frame close-up")
	expect(state.jobs.children(job.id).some((child) => child.callId.startsWith("scene:two"))).toBe(false)
	done(state.jobs, retry.id, { ok: true, text: "Corrected", attachments: [{ assetId: "correct-frame" }] })
	await state.coordinator.poll(job, signal)
	review(state.jobs, latest(state.jobs, job.id).id)
	await state.coordinator.poll(job, signal)
	expect(latest(state.jobs, job.id).args.reference_images).toEqual(["correct-frame"])
	expect(state.jobs.get(state.jobs.children(job.id)[1].id)?.result?.attachments?.[0].assetId).toBe("bad-collage")
})
it("bounds correction attempts and never publishes a story that still fails review", async () => {
	const state = setup(),
		job = root(state.jobs)
	await plan(state, job)
	for (let attempt = 1; attempt <= 3; attempt++) {
		if (attempt > 1) await state.coordinator.poll(job, signal)
		done(state.jobs, latest(state.jobs, job.id).id, {
			ok: true,
			text: "Bad image",
			attachments: [{ assetId: `bad-${attempt}` }],
		})
		await state.coordinator.poll(job, signal)
		review(state.jobs, latest(state.jobs, job.id).id, false)
		await state.coordinator.poll(job, signal)
	}
	expect(state.coordinator.strips.get(job.id)?.status).toBe("failed")
	expect(state.jobs.children(job.id).filter((child) => child.name === "generate_image")).toHaveLength(3)
	expect(state.backend.publish).not.toHaveBeenCalled()
})
it("resumes a pending review after a database restart without regenerating its accepted image", async () => {
	const folder = mkdtempSync(join(tmpdir(), "reviewed-story-"))
	folders.push(folder)
	const path = join(folder, "jobs.sqlite")
	const first = setup(path),
		job = root(first.jobs)
	await plan(first, job)
	done(first.jobs, latest(first.jobs, job.id).id, {
		ok: true,
		text: "Image",
		attachments: [{ assetId: "saved-frame" }],
	})
	await first.coordinator.poll(job, signal)
	const critic = latest(first.jobs, job.id)
	first.db.close()
	const next = setup(path)
	await next.coordinator.start(job)
	await next.coordinator.poll(job, signal)
	expect(next.jobs.children(job.id).at(-1)?.id).toBe(critic.id)
	expect(next.backend.compile).not.toHaveBeenCalled()
	review(next.jobs, critic.id)
	await next.coordinator.poll(job, signal)
	expect(next.jobs.children(job.id).filter((child) => child.name === "generate_image")).toHaveLength(1)
	expect(latest(next.jobs, job.id).args.reference_images).toEqual(["saved-frame"])
})
it.each(["failed", "unknown"] as const)("never advances or repeats a %s image job", async (status) => {
	const state = setup(),
		job = root(state.jobs)
	await plan(state, job)
	const visual = latest(state.jobs, job.id)
	state.jobs.finish(visual.id, status, { ok: false, text: "Accepted outcome uncertain" })
	await state.coordinator.poll(job, signal)
	await state.coordinator.poll(job, signal)
	expect(state.coordinator.strips.get(job.id)?.status).toBe(status)
	expect(state.jobs.children(job.id)).toHaveLength(2)
	expect(state.backend.publish).not.toHaveBeenCalled()
})
it("reviews reused media without silently generating a replacement", async () => {
	const state = setup(),
		job = root(state.jobs)
	await plan(state, job, {
		...recipe,
		scenes: [{ id: "one", type: "picture", asset_id: "owned", description: "Clara holds a glass" }],
	})
	expect(latest(state.jobs, job.id).name).toBe("comic_scene_review")
	review(state.jobs, latest(state.jobs, job.id).id, false)
	await state.coordinator.poll(job, signal)
	expect(state.coordinator.strips.get(job.id)?.status).toBe("failed")
	expect(state.jobs.children(job.id).some((child) => child.name === "generate_image")).toBe(false)
})
it("reports cancelled only after accepted children reach terminal state", async () => {
	const state = setup(),
		job = root(state.jobs)
	await plan(state, job)
	const cancelled = { ...job, cancelRequested: true }
	expect(await state.coordinator.poll(cancelled, signal)).toBeNull()
	state.jobs.finish(latest(state.jobs, job.id).id, "cancelled", { ok: false, text: "Cancelled" })
	expect(await state.coordinator.poll(cancelled, signal)).toMatchObject({ ok: false, data: { cancelled: true } })
})
it("gives actionable admission errors rather than accepting guessed recipe fields", () => {
	expect(() => parseComicRequest({ title: "Old", scenes: [{ type: "image" }] })).toThrow(/Use.*story/)
	expect(() => parseComicRequest({ story: "" })).toThrow(/story/)
	expect(
		parseComicRequest({ story: "1. Clara walks.\n2. Her hand opens the door.", asset_ids: ["owned"] }),
	).toMatchObject({ asset_ids: ["owned"] })
	expect(() =>
		parseComicPlan({ title: "Bad", scenes: [{ id: "one", type: "picture", prompt: "scene", unexpected: true }] }),
	).toThrow(/unexpected.*Allowed/)
})

it("discards resolved rejected reference metadata when replacing a scene task", async () => {
	const state = setup(),
		job = root(state.jobs)
	await plan(state, job)
	const record = state.coordinator.strips.get(job.id)!
	record.tasks[0].reference_assets = [{ asset_id: "rejected-reference", label: "old", kind: "image" }]
	record.tasks[0].references_resolved = true
	record.tasks[0].identity_assets = [{ asset_id: "old-portrait", character: "clara" }]
	state.coordinator.strips.save(record)
	done(state.jobs, latest(state.jobs, job.id).id, { ok: true, text: "Bad", attachments: [{ assetId: "bad" }] })
	await state.coordinator.poll(job, signal)
	review(state.jobs, latest(state.jobs, job.id).id, false)
	await state.coordinator.poll(job, signal)
	const replacement = state.coordinator.strips.get(job.id)!.tasks[0]
	expect(replacement.reference_assets).toBeUndefined()
	expect(replacement.identity_assets).toBeUndefined()
	expect(replacement.args.reference_images).toBeUndefined()
	expect(replacement.attempt).toBe(2)
})

it("recognizes ordered lists with actual, escaped, or inline scene separators", () => {
	expect(numberedSceneCount("1. Rain\n2. Door")).toBe(2)
	expect(numberedSceneCount("1. Rain\\n2. Door")).toBe(2)
	expect(numberedSceneCount("1. Rain. 2. Door.")).toBe(2)
	expect(numberedSceneCount("3. Incomplete sequence")).toBeUndefined()
})

it("ignores redundant planner definitions of Clara without replacing her canonical identity", () => {
	const parsed = parseComicPlan({
		...recipe,
		characters: [{ id: "clara", description: "Wrong identity", reference_asset_id: "wrong-portrait" }],
	})
	expect(parsed.characters).toEqual([])
	expect(parsed.scenes[0].character).toBe("clara")
})

it("passes a restored identity snapshot to compilation instead of reading a newer profile", async () => {
	const state = setup(),
		job = root(state.jobs)
	await state.coordinator.start(job)
	await state.coordinator.poll(job, signal)
	const profile = { reference_sha256: "original", style: "Original" }
	done(state.jobs, latest(state.jobs, job.id).id, { ok: true, text: "Restored", data: { plan: recipe, profile } })
	await state.coordinator.poll(job, signal)
	expect(state.backend.compile).toHaveBeenCalledWith(expect.objectContaining({ title: recipe.title }), profile)
})
