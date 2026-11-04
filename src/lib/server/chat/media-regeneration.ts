import { VIDEO_MODELS, WAN_OPTIONS } from "../integrations/video-config"
import type { MediaProvenance } from "./media-records"

/** Regenerate frozen inputs; a new seed remains the pipeline implementation's choice. */
export function mediaRegenerationInput(
	mime: string,
	provenance: MediaProvenance | null,
): { name: "generate_image" | "edit_image" | "generate_video"; args: Record<string, unknown> } {
	const p = provenance?.parameters
	if (!p) throw new Error("Saved generation settings are unavailable for this file")
	if (mime.startsWith("image/") && ["generate_image", "edit_image"].includes(provenance.tool)) {
		if (typeof p.image_generation_error === "string") throw new Error(p.image_generation_error)
		const generation = p.image_generation as { pipeline?: unknown; settings?: Record<string, unknown> } | undefined
		if (
			!generation?.pipeline ||
			!generation.settings ||
			typeof p.model_id !== "string" ||
			generation.settings.model_id !== p.model_id
		)
			throw new Error(
				typeof p.image_generation_error === "string"
					? p.image_generation_error
					: "Saved image pipeline or model is unavailable; migrate or repair its retained generation record",
			)
		const edit = provenance.tool === "edit_image"
		const prompt = edit ? p.instruction : p.prompt
		if (typeof prompt !== "string" || !prompt.trim())
			throw new Error("The original generation prompt is unavailable")
		if (edit && (typeof p.input_path !== "string" || !p.input_path.trim()))
			throw new Error("The source image is unavailable")
		return {
			name: edit ? ("edit_image" as const) : ("generate_image" as const),
			args: {
				model: p.model_id,
				[edit ? "instruction" : "prompt"]: prompt,
				...(edit ? { input_path: p.input_path } : {}),
				identities: p.identities ?? [],
				image_generation: generation,
			},
		}
	}
	if (!mime.startsWith("video/") || provenance.tool !== "generate_video")
		throw new Error("This file cannot be regenerated")
	const model = p.model
	if (typeof model !== "string" || !Object.hasOwn(VIDEO_MODELS, model))
		throw new Error("The original generation model is unavailable")
	for (const key of ["width", "height", "steps", "guidance"])
		if (typeof p[key] !== "number" || !Number.isFinite(p[key])) throw new Error(`Saved ${key} is unavailable`)
	const prompt = p.prompt
	if (typeof prompt !== "string" || !prompt.trim()) throw new Error("The original generation prompt is unavailable")
	const args: Record<string, unknown> = { model, prompt, seed: -1 }
	const keys = [
		"width",
		"height",
		"steps",
		"guidance",
		"negative_prompt",
		"sampler",
		"scheduler",
		"duration_seconds",
		"include_audio",
		"include_reference_video_audio",
		"reference_image_size",
		"start_frame",
		"end_frame",
		"reference_images",
		"reference_videos",
		"reference_audios",
		...WAN_OPTIONS,
	]
	for (const key of keys) if (p[key] !== undefined) args[key] = p[key]
	// Video backend settings already contain the identity-expanded prompt.
	args.entities = []
	if (typeof p.duration_seconds !== "number") throw new Error("Saved video duration is unavailable")
	if (model === "wan-remix" && typeof p.start_frame !== "string")
		throw new Error("The saved starting frame is unavailable")
	const count =
		["start_frame", "end_frame"].filter((k) => typeof p[k] === "string").length +
		["reference_images", "reference_videos", "reference_audios"].reduce(
			(n, k) => n + (Array.isArray(p[k]) ? p[k].length : 0),
			0,
		)
	if (Array.isArray(p.references) && p.references.length !== count)
		throw new Error("The original reference inputs are unavailable")
	return { name: "generate_video" as const, args }
}
export function canRegenerateMedia(mime: string, provenance: MediaProvenance | null): boolean {
	try {
		mediaRegenerationInput(mime, provenance)
		return true
	} catch {
		return false
	}
}
