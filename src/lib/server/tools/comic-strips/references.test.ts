import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { getAsset, getAssetWithSha256, saveAssetBuffer } from "../../chat/assets"
import { compileComic, resolveComicReferences } from "./media"
import { parseComicPlan } from "./spec"
import type { ComicRecord } from "./store"

type Saved = NonNullable<ReturnType<typeof getAssetWithSha256>> & { path: string }
const mocks = vi.hoisted(() => ({ assets: new Map<string, Saved>() }))
vi.mock("../../chat/assets", () => ({
	getAsset: vi.fn((id: string) => mocks.assets.get(id) ?? null),
	getAssetWithSha256: vi.fn((id: string) => mocks.assets.get(id) ?? null),
	getAssetLocalPath: vi.fn((id: string) => {
		const asset = mocks.assets.get(id)
		if (!asset) throw new Error("Missing owned asset")
		return asset.path
	}),
	saveAssetBuffer: vi.fn(),
}))
const exec = promisify(execFile)
let folder: string
let video: string
const signal = new AbortController().signal
function register(id: string, mimeType: string, path: string): Saved {
	const bytes = readFileSync(path)
	const asset = {
		id,
		mimeType,
		path,
		filename: id,
		sizeBytes: bytes.length,
		url: `/api/assets/${id}`,
		width: 64,
		height: 64,
		sha256: createHash("sha256").update(bytes).digest("hex"),
	}
	mocks.assets.set(id, asset)
	return asset
}
beforeAll(async () => {
	folder = mkdtempSync(join(tmpdir(), "comic-references-"))
	video = join(folder, "colors.mp4")
	// Tiny CPU-only fixture: red first frame, blue last frame. No inference services.
	await exec("ffmpeg", [
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		"color=c=red:s=64x64:r=2:d=1",
		"-f",
		"lavfi",
		"-i",
		"color=c=blue:s=64x64:r=2:d=1",
		"-filter_complex",
		"[0:v][1:v]concat=n=2:v=1:a=0[v]",
		"-map",
		"[v]",
		"-an",
		"-c:v",
		"libx264",
		"-threads",
		"1",
		"-pix_fmt",
		"yuv420p",
		video,
	])
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))
beforeEach(() => {
	vi.clearAllMocks()
	mocks.assets.clear()
	register("image", "image/webp", resolve("data/video/clara-reference.webp"))
	register("clip", "video/mp4", video)
	vi.mocked(saveAssetBuffer).mockImplementation((bytes, options) => {
		const path = join(folder, `${options.id!}.png`)
		writeFileSync(path, bytes)
		return Promise.resolve(register(options.id!, options.mimeType, path))
	})
})
async function record(scenes: unknown[]): Promise<ComicRecord> {
	const compiled = await compileComic(parseComicPlan({ title: "Continuity", scenes }))
	return { ...compiled, id: "strip", asset_id: "manifest", status: "generating" }
}

it("binds a generated scene output alongside Clara's saved identity with correct image labels", async () => {
	const strip = await record([
		{ id: "one", type: "picture", prompt: "garden" },
		{
			id: "two",
			type: "picture",
			character: "clara",
			prompt: "Lift the glass",
			references: [
				{ scene_id: "one", purpose: "Same garden and clothing" },
				{ asset_id: "image", purpose: "Lighting" },
			],
		},
	])
	const task = strip.tasks[1]
	expect(task.tool).toBe("edit_image")
	expect(task.args.reference_paths).toBeUndefined()
	await expect(resolveComicReferences(strip, task, signal)).rejects.toThrow("no proven visual output")
	register("generated-panel", "image/webp", resolve("data/video/clara-reference.webp"))
	strip.scenes[0].asset_id = "generated-panel"
	const args = await resolveComicReferences(strip, task, signal)
	expect(args.input_path).toBeDefined()
	expect(args.reference_paths).toEqual([mocks.assets.get("generated-panel")!.path, mocks.assets.get("image")!.path])
	expect(args.instruction).toContain("<image1>: Primary character identity")
	expect(args.instruction).toContain("<image2>: Scene one. Same garden and clothing")
	expect(args.instruction).toContain("<image3>: Asset image. Lighting")
})

it("passes multiple image and video asset references to animation with independently numbered labels", async () => {
	const strip = await record([
		{ id: "one", type: "animation", asset_id: "clip" },
		{
			id: "two",
			type: "animation",
			character: "clara",
			prompt: "Continue the action",
			include_audio: false,
			include_reference_video_audio: false,
			references: [
				{ scene_id: "one", purpose: "Motion and garden" },
				{ asset_id: "image", purpose: "Clothing" },
			],
		},
	])
	const args = await resolveComicReferences(strip, strip.tasks[0], signal)
	expect(args).toMatchObject({
		reference_image: expect.any(String) as unknown,
		reference_images: ["image"],
		reference_videos: ["clip"],
		include_audio: false,
		include_reference_video_audio: false,
	})
	expect(args.prompt).toContain("<Picture 1>: Primary character identity")
	expect(args.prompt).toContain("<Picture 2>: Asset image. Clothing")
	expect(args.prompt).toContain("<Video 1>: Scene one. Motion and garden")
})

it("extracts accurate first/last video frames as owned reusable images using only CPU media processing", async () => {
	const strip = await record([
		{ id: "one", type: "animation", asset_id: "clip" },
		{
			id: "two",
			type: "picture",
			prompt: "Continue the scene",
			references: [
				{ scene_id: "one", frame: "first" },
				{ asset_id: "clip", frame: "last" },
			],
		},
	])
	expect(saveAssetBuffer).not.toHaveBeenCalled()
	const args = await resolveComicReferences(strip, strip.tasks[0], signal)
	const paths = args.reference_paths as string[]
	expect(paths).toHaveLength(2)
	for (const [index, path] of paths.entries()) {
		const { stdout } = await exec(
			"ffmpeg",
			[
				"-v",
				"error",
				"-hwaccel",
				"none",
				"-i",
				path,
				"-vf",
				"scale=1:1",
				"-frames:v",
				"1",
				"-threads",
				"1",
				"-f",
				"rawvideo",
				"-pix_fmt",
				"rgb24",
				"pipe:1",
			],
			{ encoding: "buffer" },
		)
		expect(stdout[index === 0 ? 0 : 2]).toBeGreaterThan(200)
		expect(stdout[index === 0 ? 2 : 0]).toBeLessThan(20)
	}
	expect(saveAssetBuffer).toHaveBeenCalledTimes(2)
	expect(await resolveComicReferences(strip, strip.tasks[0], signal)).toEqual(args)
	expect(saveAssetBuffer).toHaveBeenCalledTimes(2)
	expect(args.instruction).toContain("Scene one (first frame)")
	expect(args.instruction).toContain("Asset clip (last frame)")
	expect(strip.tasks[0].reference_assets).toEqual([
		{ asset_id: expect.stringMatching(/^comic-frame-/) as unknown, kind: "image", label: "<image1>" },
		{ asset_id: expect.stringMatching(/^comic-frame-/) as unknown, kind: "image", label: "<image2>" },
	])
})

it("validates owned reference types and model limits before any scene starts", async () => {
	await expect(
		record([{ id: "one", type: "picture", prompt: "garden", references: [{ asset_id: "private" }] }]),
	).rejects.toThrow("owned")
	await expect(
		record([{ id: "one", type: "picture", prompt: "garden", references: [{ asset_id: "clip" }] }]),
	).rejects.toThrow("frame=first or last")
	await expect(
		record([{ id: "one", type: "picture", prompt: "garden", references: [{ asset_id: "image", frame: "last" }] }]),
	).rejects.toThrow("video reference")
	await expect(
		record([
			{
				id: "one",
				type: "animation",
				character: "clara",
				prompt: "garden",
				references: Array.from({ length: 9 }, () => ({ asset_id: "image" })),
			},
		]),
	).rejects.toThrow("reference limits")
	await expect(
		record([
			{
				id: "one",
				type: "animation",
				prompt: "garden",
				references: Array.from({ length: 4 }, () => ({ asset_id: "clip" })),
			},
		]),
	).rejects.toThrow("reference limits")
	vi.mocked(getAsset).mockImplementation((id) =>
		id === "audio" ? { ...mocks.assets.get("image")!, mimeType: "audio/wav" } : (mocks.assets.get(id) ?? null),
	)
	await expect(
		record([{ id: "one", type: "animation", prompt: "garden", references: [{ asset_id: "audio" }] }]),
	).rejects.toThrow("video asset")
})

it.each([
	{ scene_id: "one" },
	{ scene_id: "future" },
	{ scene_id: "missing" },
	{ scene_id: "one", asset_id: "image" },
	{},
	{ asset_id: "clip", frame: "middle" },
])("rejects ambiguous, self, forward and invalid references: %j", (reference) => {
	expect(() =>
		parseComicPlan({
			title: "Invalid",
			scenes: [
				{ id: "one", type: "picture", prompt: "garden", references: [reference] },
				{ id: "future", type: "picture", prompt: "later" },
			],
		}),
	).toThrow()
})
it("round-trips reference recipes and rejects generation overrides on reused scenes", () => {
	const plan = parseComicPlan({
		title: "Continuity",
		scenes: [
			{ id: "one", type: "picture", asset_id: "image" },
			{ id: "two", type: "animation", prompt: "continue", references: [{ scene_id: "one", purpose: "garden" }] },
		],
	})
	expect(parseComicPlan(JSON.parse(JSON.stringify(plan)) as Record<string, unknown>)).toEqual(plan)
	expect(() =>
		parseComicPlan({
			title: "Invalid",
			scenes: [{ id: "one", type: "picture", asset_id: "image", references: [{ asset_id: "image" }] }],
		}),
	).toThrow("generation overrides")
})
