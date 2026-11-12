import { processMedia } from "./media-processing"

export type VideoFrame = "first" | "middle" | "last"
interface StitchedVideo {
	asset_id: string
	duration_seconds: number
	width: number
	height: number
}
export function extractVideoFrame(id: string, frame: VideoFrame, signal?: AbortSignal): Promise<string> {
	return processMedia({ op: "extract-frame", id, frame }, signal)
}
export function stitchVideos(
	ids: string[],
	includeAudio: boolean,
	filename: string,
	signal?: AbortSignal,
): Promise<StitchedVideo> {
	return processMedia({ op: "stitch-videos", ids, includeAudio, filename }, signal)
}
