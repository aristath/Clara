import { IMAGE_MODELS } from "../integrations/image-config"
import { VIDEO_MODELS, WAN_NUMBERS, WAN_STRINGS } from "../integrations/video-config"
import type { MediaProvenance } from "./media-records"

const common = ["width", "height", "steps", "guidance", "negative_prompt", "sampler", "scheduler"]
function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** Reuse saved inputs, never the output image itself or today's recipe defaults. */
export function mediaRegenerationInput(mime: string, provenance: MediaProvenance | null) {
	const p = provenance?.parameters
	if (!p) throw new Error("Saved generation settings are unavailable for this file")
	const image = mime.startsWith("image/") && ["generate_image", "edit_image"].includes(provenance.tool)
	const video = mime.startsWith("video/") && ["generate_video", "generate_clara_animation"].includes(provenance.tool)
	if (!image && !video) throw new Error("This file cannot be regenerated")
	const savedModel = image ? (p.model_id ?? p.model) : p.model
	const model =
		image && typeof savedModel === "string" && !Object.hasOwn(IMAGE_MODELS, savedModel)
			? Object.entries(IMAGE_MODELS).find(([, value]) => value.name === savedModel)?.[0]
			: savedModel
	if (typeof model !== "string" || !Object.hasOwn(image ? IMAGE_MODELS : VIDEO_MODELS, model))
		throw new Error("The original generation model is unavailable")
	for (const key of ["width", "height", "steps", "guidance"])
		if (typeof p[key] !== "number" || !Number.isFinite(p[key])) throw new Error(`Saved ${key} is unavailable`)
	const prompt = image && provenance.tool === "edit_image" ? p.instruction : p.prompt
	if (typeof prompt !== "string" || !prompt.trim()) throw new Error("The original generation prompt is unavailable")
	const edit = image && provenance.tool === "edit_image"
	const args: Record<string, unknown> = { model, [edit ? "instruction" : "prompt"]: prompt, seed: -1 }
	if (edit) {
		if (typeof p.input_path !== "string" || !p.input_path.trim()) throw new Error("The source image is unavailable")
		args.input_path = p.input_path
	}
	const keys = image
		? [...common, "transparent_background", "explicit"]
		: [
				...common,
				"duration_seconds",
				"include_audio",
				"include_reference_video_audio",
				"reference_image_size",
				"start_frame",
				"end_frame",
				"reference_images",
				"reference_videos",
				"reference_audios",
				...Object.keys(WAN_NUMBERS),
				...WAN_STRINGS,
				"tiled_vae",
			]
	for (const key of keys) if (p[key] !== undefined) args[key] = p[key]
	if (image) {
		args.identities = p.identities ?? []
		const style = object(p.style)
		args.style = typeof p.style === "string" ? p.style : (style.id ?? "none")
		if (style.strength !== undefined) args.style_strength = style.strength
		else if (p.style_strength !== undefined) args.style_strength = p.style_strength
		if (edit) {
			const reid = object(p.reid)
			if (reid.strength !== undefined) args.reid_strength = reid.strength
			else if (p.reid_strength !== undefined) args.reid_strength = p.reid_strength
		}
		args.explicit = p.explicit ?? false
		args.transparent_background = p.transparent_background ?? false
	} else {
		// Video backend settings already contain the identity-expanded prompt.
		args.identities = []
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
	}
	return {
		name: edit ? ("edit_image" as const) : image ? ("generate_image" as const) : ("generate_video" as const),
		args,
	}
}

export function canRegenerateMedia(mime: string, provenance: MediaProvenance | null): boolean {
	try {
		mediaRegenerationInput(mime, provenance)
		return true
	} catch {
		return false
	}
}
