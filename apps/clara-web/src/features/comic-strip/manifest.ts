export const COMIC_MIME = "application/vnd.clara.comic-strip+json"
export interface PlaybackScene {
	id: string
	type: "picture" | "animation"
	asset_id: string
	narration_asset_id?: string
	caption?: string
	duration_seconds?: number
	advance: "duration" | "media_end" | "manual"
	include_audio?: boolean
}
export interface PlaybackManifest {
	schema: "clara.comic-strip"
	version: 1
	id: string
	title: string
	scenes: PlaybackScene[]
}
function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}
function assetId(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(value)
}
/** Read only playback fields. Never interpret recipe text, captions or extra fields as code/HTML. */
export function parseManifest(input: unknown): PlaybackManifest {
	if (!record(input) || input.schema !== "clara.comic-strip" || input.version !== 1)
		throw new Error("This file is not a supported Clara comic strip.")
	if (!assetId(input.id) || typeof input.title !== "string" || input.title.length > 200)
		throw new Error("The story has an invalid identity or title.")
	if (!Array.isArray(input.scenes) || input.scenes.length < 1 || input.scenes.length > 32)
		throw new Error("The story must contain 1–32 scenes.")
	const ids = new Set<string>()
	const scenes = input.scenes.map((value: unknown): PlaybackScene => {
		if (!record(value) || !assetId(value.id) || ids.has(value.id) || !assetId(value.asset_id))
			throw new Error("A scene has a missing asset or an invalid/duplicate identity.")
		ids.add(value.id)
		if (value.type !== "picture" && value.type !== "animation") throw new Error("Unsupported scene type.")
		if (value.advance !== "manual" && value.advance !== "duration" && value.advance !== "media_end")
			throw new Error("Unsupported scene timing.")
		if (value.narration_asset_id !== undefined && !assetId(value.narration_asset_id))
			throw new Error("Invalid narration asset.")
		if (value.caption !== undefined && (typeof value.caption !== "string" || value.caption.length > 4000))
			throw new Error("Invalid scene caption.")
		if (value.include_audio !== undefined && typeof value.include_audio !== "boolean")
			throw new Error("Invalid animation sound setting.")
		if (
			value.duration_seconds !== undefined &&
			(typeof value.duration_seconds !== "number" ||
				!Number.isFinite(value.duration_seconds) ||
				value.duration_seconds <= 0)
		)
			throw new Error("Invalid scene duration.")
		if (value.advance === "duration" && value.duration_seconds === undefined)
			throw new Error("A timed scene is missing its duration.")
		if (value.advance === "media_end" && value.type === "picture" && !value.narration_asset_id)
			throw new Error("A scene waiting for media has no media to play.")
		return {
			id: value.id,
			type: value.type,
			asset_id: value.asset_id,
			narration_asset_id: value.narration_asset_id,
			caption: value.caption,
			duration_seconds: value.duration_seconds,
			advance: value.advance,
			include_audio: value.include_audio,
		}
	})
	return { schema: "clara.comic-strip", version: 1, id: input.id, title: input.title, scenes }
}
export function monogatariScript(manifest: PlaybackManifest) {
	return {
		Start: [
			...manifest.scenes.map((_scene, index) => ({ ClaraScene: index })),
			{ ClaraScene: manifest.scenes.length },
		],
	}
}
