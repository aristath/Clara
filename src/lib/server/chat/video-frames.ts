import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { currentUserId } from "../core/users"
import { getAssetLocalPath, getAssetWithSha256, saveAssetBuffer, saveAssetFile } from "./assets"
import { mediaCatalog } from "./media-catalog"

const exec = promisify(execFile)
export type VideoFrame = "first" | "middle" | "last"
const pending = new Map<string, Promise<string>>()

interface VideoInfo {
	duration: number
	width: number
	height: number
	fps: number
	audio: boolean
}
async function inspectVideo(assetId: string, signal?: AbortSignal): Promise<VideoInfo> {
	const asset = getAssetWithSha256(assetId)
	if (!asset?.mimeType.startsWith("video/")) throw new Error("Source must be an accessible video asset")
	const { stdout } = await exec(
		process.env.MEDIA_FFPROBE ?? "ffprobe",
		[
			"-v",
			"error",
			"-show_entries",
			"stream=codec_type,width,height,duration,avg_frame_rate:format=duration",
			"-of",
			"json",
			getAssetLocalPath(assetId),
		],
		{ timeout: 15_000, maxBuffer: 1024 * 1024, signal },
	)
	const info = JSON.parse(stdout) as {
		streams?: { codec_type?: string; width?: number; height?: number; duration?: string; avg_frame_rate?: string }[]
		format?: { duration?: string }
	}
	const video = info.streams?.find((stream) => stream.codec_type === "video")
	const duration = [Number(video?.duration), Number(info.format?.duration)].find((n) => Number.isFinite(n) && n > 0)
	if (!video || !duration || !video.width || !video.height)
		throw new Error("Video has no valid video stream or duration")
	const [numerator, denominator = "1"] = (video.avg_frame_rate ?? "24").split("/")
	const rate = Number(numerator) / Number(denominator)
	return {
		duration,
		width: video.width,
		height: video.height,
		fps: Number.isFinite(rate) && rate > 0 ? rate : 24,
		audio: info.streams!.some((stream) => stream.codec_type === "audio"),
	}
}

/** CPU-only extraction; no model or GPU handoff. */
export async function extractVideoFrame(assetId: string, frame: VideoFrame, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted()
	const source = getAssetWithSha256(assetId)
	if (!source?.mimeType.startsWith("video/")) throw new Error("Frame source must be an accessible video asset")
	const id = "video-frame-" + createHash("sha256").update(`v1:${assetId}:${source.sha256}:${frame}`).digest("hex")
	const existing = getAssetWithSha256(id)
	if (existing) {
		if (existing.mimeType !== "image/png" || !(await stat(getAssetLocalPath(id))).isFile())
			throw new Error("Saved video frame is unavailable")
		if (source.nsfw && !existing.nsfw) mediaCatalog().update(id, { nsfw: true })
		return id
	}
	const key = `${currentUserId()}:${id}`
	const inFlight = pending.get(key)
	if (inFlight) {
		const saved = await inFlight
		signal?.throwIfAborted()
		return saved
	}
	const work = (async () => {
		const path = getAssetLocalPath(assetId)
		const { duration } = await inspectVideo(assetId, signal)
		const seek = frame === "middle" ? duration / 2 : frame === "last" ? Math.max(0, duration - 1) : 0
		const { stdout } = await exec(
			process.env.MEDIA_FFMPEG ?? "ffmpeg",
			[
				"-v",
				"error",
				"-nostdin",
				"-hwaccel",
				"none",
				"-threads",
				"1",
				...(seek > 0 ? ["-ss", String(seek)] : []),
				"-i",
				path,
				"-map",
				"0:v:0",
				"-filter_threads",
				"1",
				...(frame === "last" ? ["-vf", "reverse"] : []),
				"-frames:v",
				"1",
				"-an",
				"-threads",
				"1",
				"-c:v",
				"png",
				"-f",
				"image2pipe",
				"pipe:1",
			],
			{ encoding: "buffer", timeout: 60_000, maxBuffer: 32 * 1024 * 1024, signal },
		)
		signal?.throwIfAborted()
		if (!stdout.length) throw new Error("Video has no decodable reference frame")
		await saveAssetBuffer(stdout, {
			id,
			filename: `video-${frame}-frame.png`,
			mimeType: "image/png",
			nsfw: getAssetWithSha256(assetId)?.nsfw ?? source.nsfw ?? false,
			source: "tool",
			provenance: { tool: "media_extract_frames", parameters: { source_asset_id: assetId, frame } },
		})
		return id
	})()
	pending.set(key, work)
	try {
		return await work
	} finally {
		pending.delete(key)
	}
}

interface StitchedVideo {
	asset_id: string
	duration_seconds: number
	width: number
	height: number
}
const pendingMovies = new Map<string, Promise<StitchedVideo>>()
/** Join existing clips in order; normalize video and audio with one CPU encoder. */
export async function stitchVideos(
	ids: string[],
	includeAudio: boolean,
	filename: string,
	signal?: AbortSignal,
): Promise<StitchedVideo> {
	signal?.throwIfAborted()
	const sources = ids.map((id) => {
		const source = getAssetWithSha256(id)
		if (!source?.mimeType.startsWith("video/")) throw new Error("Every clip must be an accessible video asset")
		return source
	})
	const digest = createHash("sha256")
		.update(JSON.stringify(["v1", sources.map((s) => [s.id, s.sha256]), includeAudio, filename]))
		.digest("hex")
	const id = "stitched-video-" + digest
	const key = `${currentUserId()}:${id}`
	const inFlight = pendingMovies.get(key)
	if (inFlight) {
		const result = await inFlight
		signal?.throwIfAborted()
		return result
	}
	const work = (async () => {
		const clips: VideoInfo[] = []
		for (const source of sources) clips.push(await inspectVideo(source.id, signal))
		const width = Math.floor(clips[0].width / 2) * 2,
			height = Math.floor(clips[0].height / 2) * 2
		if (!width || !height) throw new Error("Video dimensions must be at least 2 pixels")
		const fps = clips[0].fps
		const duration = clips.reduce((n, c) => n + c.duration, 0)
		const result = { asset_id: id, duration_seconds: duration, width, height }
		const nsfw = sources.some((s) => getAssetWithSha256(s.id)?.nsfw)
		const existing = getAssetWithSha256(id)
		if (existing) {
			if (existing.mimeType !== "video/mp4" || !(await stat(getAssetLocalPath(id))).isFile())
				throw new Error("Saved movie is unavailable")
			if (nsfw && !existing.nsfw) mediaCatalog().update(id, { nsfw: true })
			return result
		}
		const audio = includeAudio && clips.some((c) => c.audio)
		const filters: string[] = []
		const inputs: string[] = []
		for (const [index, clip] of clips.entries()) {
			inputs.push("-hwaccel", "none", "-threads", "1", "-i", getAssetLocalPath(sources[index].id))
			filters.push(
				`[${index}:v:0]setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${index}]`,
			)
			if (audio)
				filters.push(
					clip.audio
						? `[${index}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${clip.duration},asetpts=PTS-STARTPTS[a${index}]`
						: `anullsrc=r=48000:cl=stereo,atrim=duration=${clip.duration},asetpts=PTS-STARTPTS[a${index}]`,
				)
		}
		filters.push(
			clips.map((_, i) => `[v${i}]${audio ? `[a${i}]` : ""}`).join("") +
				`concat=n=${clips.length}:v=1:a=${audio ? 1 : 0}[video]${audio ? "[audio]" : ""}`,
		)
		const temp = await mkdtemp(join(tmpdir(), "clara-movie-"))
		try {
			const output = join(temp, "movie.mp4")
			await exec(
				process.env.MEDIA_FFMPEG ?? "ffmpeg",
				[
					"-v",
					"error",
					"-nostdin",
					...inputs,
					"-filter_complex_threads",
					"1",
					"-filter_complex",
					filters.join(";"),
					"-map",
					"[video]",
					...(audio ? ["-map", "[audio]", "-c:a", "aac", "-b:a", "192k"] : ["-an"]),
					"-c:v",
					"libx264",
					"-preset",
					"veryfast",
					"-crf",
					"18",
					"-pix_fmt",
					"yuv420p",
					"-threads",
					"1",
					"-movflags",
					"+faststart",
					output,
				],
				{ timeout: 600_000, maxBuffer: 1024 * 1024, signal },
			)
			signal?.throwIfAborted()
			const asset = await saveAssetFile(
				output,
				filename,
				"video/mp4",
				{
					tool: "media_stitch_videos",
					parameters: { ids, include_audio: includeAudio, width, height, fps },
				},
				sources.some((s) => getAssetWithSha256(s.id)?.nsfw ?? s.nsfw ?? false),
				id,
			)
			mediaCatalog().update(asset.id, { width, height })
			return result
		} finally {
			await rm(temp, { recursive: true, force: true })
		}
	})()
	pendingMovies.set(key, work)
	try {
		return await work
	} finally {
		pendingMovies.delete(key)
	}
}
