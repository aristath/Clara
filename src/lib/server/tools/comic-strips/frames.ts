import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import { promisify } from "node:util"
import { getAssetLocalPath, getAssetWithSha256, saveAssetBuffer } from "../../chat/assets"

const exec = promisify(execFile)
/** CPU-only extraction; stable owned assets survive a retry or server restart. */
export async function extractComicFrame(
	stripId: string,
	assetId: string,
	frame: "first" | "middle" | "last",
	duration: number,
	signal: AbortSignal,
) {
	signal.throwIfAborted()
	const source = getAssetWithSha256(assetId)
	if (!source?.mimeType.startsWith("video/")) throw new Error("Frame source must be an owned video asset")
	const id =
		"comic-frame-" + createHash("sha256").update(`v1:${stripId}:${assetId}:${source.sha256}:${frame}`).digest("hex")
	const existing = getAssetWithSha256(id)
	if (existing) {
		if (existing.mimeType !== "image/png" || !(await stat(getAssetLocalPath(id))).isFile())
			throw new Error("Saved comic reference frame is unavailable")
		return id
	}
	const { stdout } = await exec(
		process.env.MEDIA_FFMPEG ?? "ffmpeg",
		[
			"-v",
			"error",
			"-nostdin",
			"-hwaccel",
			"none",
			...(frame === "last" && duration > 1 ? ["-sseof", "-1"] : []),
			...(frame === "middle" ? ["-ss", String(duration / 2)] : []),
			"-i",
			getAssetLocalPath(assetId),
			"-map",
			"0:v:0",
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
	signal.throwIfAborted()
	if (!stdout.length) throw new Error("Video has no decodable reference frame")
	await saveAssetBuffer(stdout, {
		id,
		filename: `comic-${frame}-frame.png`,
		mimeType: "image/png",
		source: "tool",
		provenance: { tool: "generate_comic_strip", parameters: { source_asset_id: assetId, frame } },
	})
	return id
}
