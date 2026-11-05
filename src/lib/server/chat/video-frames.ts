import { currentUserId } from "../core/users"
import { processMedia } from "./media-processing"

export type VideoFrame = "first" | "middle" | "last"
interface StitchedVideo {
	asset_id: string
	duration_seconds: number
	width: number
	height: number
}
const pending = new Map<string, Promise<unknown>>()

async function derive<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted()
	const key = JSON.stringify([currentUserId(), request])
	const existing = pending.get(key)
	if (existing) {
		const result = await existing
		signal?.throwIfAborted()
		return result as T
	}
	const work = processMedia<T>(request, signal)
	pending.set(key, work)
	try {
		return await work
	} finally {
		pending.delete(key)
	}
}
export function extractVideoFrame(id: string, frame: VideoFrame, signal?: AbortSignal): Promise<string> {
	return derive({ op: "extract-frame", id, frame }, signal)
}
export function stitchVideos(
	ids: string[],
	includeAudio: boolean,
	filename: string,
	signal?: AbortSignal,
): Promise<StitchedVideo> {
	return derive({ op: "stitch-videos", ids, includeAudio, filename }, signal)
}
