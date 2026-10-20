import { createHash } from "node:crypto"
import { readFolderPlaybookFile } from "../playbooks/folder-files"

export const VIDEO_MODELS = {
	"wan-remix": { model: "wan-remix", encoder: "wan_remix_umt5_bf16_comfy.safetensors" },
	"minimax-h3": { model: "minimax_h3_ref2va_pruned-Q4_K_M.gguf", encoder: "qwen3vl_32b_minimax_h3-Q4_K_M.gguf" },
}
export type VideoModelId = keyof typeof VIDEO_MODELS
export const WAN_NUMBERS: Record<string, [number, number, boolean]> = {
	fps: [1, 240, false],
	frames: [1, 16384, true],
	switch_step: [1, 9999, true],
	guidance_high: [0, 100, false],
	guidance_low: [0, 100, false],
	shift_high: [0, 100, false],
	shift_low: [0, 100, false],
	tile_size: [64, 4096, true],
	tile_overlap: [0, 4096, true],
	temporal_size: [8, 4096, true],
	temporal_overlap: [4, 4096, true],
}
export const WAN_STRINGS = ["sampler_high", "sampler_low", "scheduler_high", "scheduler_low"]
export function readVideoRecipe() {
	const source = readFolderPlaybookFile("generate-clara-video", "recipe.json").content
	const recipe = JSON.parse(source) as {
		default_model: VideoModelId
		default_subjects: string[]
		models: Record<VideoModelId, Record<string, unknown>>
	}
	if (!Object.hasOwn(VIDEO_MODELS, recipe.default_model) || !recipe.models?.[recipe.default_model])
		throw new Error("Video recipe requires a supported default_model and its generation defaults")
	return { recipe, recipeSha256: createHash("sha256").update(source).digest("hex") }
}
