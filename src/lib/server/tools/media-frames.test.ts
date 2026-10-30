import runtime from "../core/runtime-config"
const originalFfmpeg = runtime.media.ffmpeg
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: () => join(state.root, actual.currentUserId()) }
})
import { getAsset, getAssetLocalPath, saveAssetBuffer } from "../chat/assets"
import { mediaCatalog, visibleMediaRecords } from "../chat/media-catalog"
import { runWithUserContext } from "../core/users"
import { mediaTools } from "./media"
import type { ToolResult } from "./types"

const exec = promisify(execFile)
let fixtures = "",
	clip: Buffer,
	portrait: Buffer
const call = (name: string, args: Record<string, unknown>, user = "alice", signal?: AbortSignal) =>
	runWithUserContext(user, () =>
		mediaTools.find((t) => t.name === name)!.execute(args, { signal }),
	) as Promise<ToolResult>
const save = (bytes: Buffer, nsfw = false) =>
	runWithUserContext("alice", () => saveAssetBuffer(bytes, { filename: "clip.mp4", mimeType: "video/mp4", nsfw }))
interface Frame {
	frame: string
	asset_id: string
	path: string
	width: number
	height: number
	nsfw: boolean
}
const frames = (r: ToolResult) => r.data!.frames as Frame[]
async function pixels(path: string, filter = "scale=1:1") {
	const { stdout } = await exec(
		"ffmpeg",
		[
			"-v",
			"error",
			"-threads",
			"1",
			"-i",
			path,
			"-vf",
			filter,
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
	return [...stdout]
}
async function probe(id: string) {
	return runWithUserContext("alice", async () => {
		const { stdout } = await exec("ffprobe", [
			"-v",
			"error",
			"-show_streams",
			"-show_format",
			"-of",
			"json",
			getAssetLocalPath(id),
		])
		return JSON.parse(stdout) as {
			streams: { codec_type: string; width: number; height: number; duration: string; avg_frame_rate: string }[]
			format: { duration: string }
		}
	})
}
beforeAll(async () => {
	runtime.media.ffmpeg = "ffmpeg"
	fixtures = await mkdtemp(join(tmpdir(), "clara-video-fixtures-"))
	const colors = join(fixtures, "colors.mp4"),
		yellow = join(fixtures, "portrait.mp4")
	await exec("ffmpeg", [
		"-v",
		"error",
		...["red", "lime", "blue"].flatMap((color) => ["-f", "lavfi", "-i", `color=c=${color}:s=64x48:r=5:d=0.4`]),
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=1000:sample_rate=48000:duration=3",
		"-filter_complex_threads",
		"1",
		"-filter_complex",
		"[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
		"-map",
		"[v]",
		"-map",
		"3:a",
		"-c:v",
		"libx264",
		"-threads",
		"1",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		colors,
	])
	await exec("ffmpeg", [
		"-v",
		"error",
		"-f",
		"lavfi",
		"-i",
		"color=c=yellow:s=32x48:r=10:d=0.4",
		"-c:v",
		"libx264",
		"-threads",
		"1",
		"-pix_fmt",
		"yuv420p",
		yellow,
	])
	clip = await readFile(colors)
	portrait = await readFile(yellow)
})
beforeEach(async () => {
	state.root = await mkdtemp(join(tmpdir(), "clara-video-tools-"))
})
afterEach(async () => {
	await rm(state.root, { recursive: true, force: true })
})
afterAll(async () => {
	runtime.media.ffmpeg = originalFfmpeg
	await rm(fixtures, { recursive: true, force: true })
})

it("extracts the actual first/middle/last video pixels even when audio outlasts video", async () => {
	const source = await save(clip, true)
	const r = await call("media_extract_frames", { id: source.id, frames: ["last", "first", "middle"] })
	expect(r.ok).toBe(true)
	expect(frames(r).map((f) => f.frame)).toEqual(["last", "first", "middle"])
	expect(r.attachments?.map((a) => a.assetId)).toEqual(frames(r).map((f) => f.asset_id))
	for (const [index, frame] of frames(r).entries()) {
		expect(frame).toMatchObject({ width: 64, height: 48, nsfw: true })
		const rgb = await pixels(frame.path),
			channel = [2, 0, 1][index]
		expect(rgb[channel]).toBeGreaterThan(200)
		expect(rgb[(channel + 1) % 3]).toBeLessThan(20)
	}
	const repeat = await call("media_extract_frames", { id: source.id, frames: ["last", "first", "middle"] })
	expect(repeat.data).toEqual(r.data)
	expect(runWithUserContext("alice", () => visibleMediaRecords())).toHaveLength(4)
})

it("defaults to both ends, coalesces concurrent extraction and preserves NSFW when a source is reclassified", async () => {
	const source = await save(clip)
	const [a, b] = await Promise.all([
		call("media_extract_frames", { id: source.id }),
		call("media_extract_frames", { id: source.id }),
	])
	expect(a.data).toEqual(b.data)
	expect(frames(a).map((f) => f.frame)).toEqual(["first", "last"])
	runWithUserContext("alice", () => mediaCatalog().update(source.id, { nsfw: true }))
	expect(frames(await call("media_extract_frames", { id: source.id })).every((f) => f.nsfw)).toBe(true)
	expect(runWithUserContext("alice", () => visibleMediaRecords())).toHaveLength(3)
})

it("rejects inaccessible/non-video assets, malformed selections and canceled work without creating frames", async () => {
	const source = await save(clip)
	await expect(call("media_extract_frames", { id: source.id }, "bob")).rejects.toThrow("accessible video")
	const image = await runWithUserContext("alice", () =>
		saveAssetBuffer(Buffer.from("image"), { filename: "image.png", mimeType: "image/png" }),
	)
	await expect(call("media_extract_frames", { id: image.id })).rejects.toThrow("accessible video")
	for (const selection of [[], ["first", "first"], ["last", "unknown"], "last", false, null])
		await expect(call("media_extract_frames", { id: source.id, frames: selection })).rejects.toThrow(
			"frames must contain",
		)
	const controller = new AbortController()
	controller.abort()
	await expect(call("media_extract_frames", { id: source.id }, "alice", controller.signal)).rejects.toThrow()
	const bad = await save(Buffer.from("not a video"))
	await expect(call("media_extract_frames", { id: bad.id })).rejects.toThrow()
	expect(runWithUserContext("alice", () => visibleMediaRecords())).toHaveLength(3)
})

it("stitches clips in order, fits differing dimensions, preserves audio with silence and reuses the movie", async () => {
	const a = await save(clip, true),
		b = await save(portrait)
	const r = await call("media_stitch_videos", { ids: [a.id, b.id], filename: "a-movie.mp4" })
	expect(r.ok).toBe(true)
	expect(r.data).toMatchObject({ width: 64, height: 48, nsfw: true, duration_seconds: 1.6 })
	const id = r.data!.asset_id as string,
		meta = await probe(id)
	expect(meta.streams.find((s) => s.codec_type === "video")).toMatchObject({
		width: 64,
		height: 48,
		avg_frame_rate: "5/1",
	})
	expect(meta.streams.some((s) => s.codec_type === "audio")).toBe(true)
	expect(Number(meta.format.duration)).toBeCloseTo(1.6, 1)
	const ends = frames(await call("media_extract_frames", { id }))
	expect((await pixels(ends[0].path))[0]).toBeGreaterThan(200)
	const last = await pixels(ends[1].path, "crop=16:16:24:16,scale=1:1")
	expect(last[0]).toBeGreaterThan(200)
	expect(last[1]).toBeGreaterThan(200)
	expect(last[2]).toBeLessThan(20)
	expect((await pixels(ends[1].path, "crop=8:8:0:0,scale=1:1")).every((c) => c < 20)).toBe(true)
	const { stdout: silence } = await exec(
		"ffmpeg",
		[
			"-v",
			"error",
			"-i",
			r.data!.path as string,
			"-ss",
			"1.4",
			"-t",
			"0.15",
			"-map",
			"0:a:0",
			"-ac",
			"1",
			"-f",
			"f32le",
			"pipe:1",
		],
		{ encoding: "buffer" },
	)
	expect(silence.length).toBeGreaterThan(0)
	const samples = new Float32Array(silence.buffer, silence.byteOffset, silence.length / 4)
	expect(Math.max(...samples.map(Math.abs))).toBeLessThan(0.001)
	expect((await call("media_stitch_videos", { ids: [a.id, b.id], filename: "a-movie.mp4" })).data).toEqual(r.data)
	expect(runWithUserContext("alice", () => getAsset(a.id))).not.toBeNull()
	expect(runWithUserContext("alice", () => getAsset(b.id))).not.toBeNull()
})

it("honors reversed clip order and makes the requested silent movie", async () => {
	const a = await save(clip),
		b = await save(portrait)
	const r = await call("media_stitch_videos", { ids: [b.id, a.id], include_audio: false })
	expect(r.data).toMatchObject({ width: 32, height: 48 })
	const id = r.data!.asset_id as string
	expect((await probe(id)).streams.some((s) => s.codec_type === "audio")).toBe(false)
	const ends = frames(await call("media_extract_frames", { id }))
	expect((await pixels(ends[0].path))[1]).toBeGreaterThan(200)
	expect((await pixels(ends[1].path, "crop=16:16:8:16,scale=1:1"))[2]).toBeGreaterThan(200)
})

it("validates clip IDs and filenames and permits intentional repeated clips", async () => {
	const a = await save(portrait)
	for (const ids of [[], [a.id], "clip", [a.id, null]])
		await expect(call("media_stitch_videos", { ids })).rejects.toThrow("ids must contain")
	await expect(call("media_stitch_videos", { ids: [a.id, a.id] }, "bob")).rejects.toThrow("accessible video")
	for (const filename of ["../movie.mp4", "movie.mkv"])
		await expect(call("media_stitch_videos", { ids: [a.id, a.id], filename })).rejects.toThrow(/filename/i)
	const r = await call("media_stitch_videos", { ids: [a.id, a.id] })
	expect(r.data!.duration_seconds).toBeCloseTo(0.8)
})
