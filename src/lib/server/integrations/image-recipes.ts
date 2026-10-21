import { createHash } from "node:crypto"
import { readFolderPlaybookFile } from "../playbooks/folder-files"
import { IMAGE_MODELS, type ImageModelId } from "./image-config"

export interface ImageDefaults {
	width: number
	height: number
	steps: number
	guidance: number
	seed: number
	sampler: string
	scheduler: string
}
export interface ImageStyle {
	id: string
	name: string
	trigger: string
	filename: string
	default_strength?: number
}
export function readImageRecipe() {
	const source = readFolderPlaybookFile("generate-clara-image", "recipe.json").content
	const recipe = JSON.parse(source) as {
		default_model: ImageModelId
		default_style: string | null
		explicit?: boolean
		default_subjects: string[]
		style_strength: number
		reid_strength: number
		models: Record<ImageModelId, ImageDefaults>
	}
	if (!Object.hasOwn(IMAGE_MODELS, recipe.default_model) || !recipe.models?.[recipe.default_model])
		throw new Error("Image recipe requires a supported default_model and its generation defaults")
	if (recipe.explicit !== undefined && typeof recipe.explicit !== "boolean")
		throw new Error("Image recipe explicit must be a boolean")
	for (const strength of [recipe.style_strength, recipe.reid_strength])
		if (typeof strength !== "number" || !Number.isFinite(strength) || strength < 0 || strength > 2)
			throw new Error("Image recipe requires style_strength and reid_strength from 0 to 2")
	for (const [id, defaults] of Object.entries(recipe.models)) {
		if (
			!Object.hasOwn(IMAGE_MODELS, id) ||
			!defaults ||
			![defaults.width, defaults.height].every(
				(value) => Number.isInteger(value) && value >= 64 && value <= 4096 && value % 32 === 0,
			) ||
			!Number.isInteger(defaults.steps) ||
			defaults.steps < 1 ||
			defaults.steps > 2147483647 ||
			typeof defaults.guidance !== "number" ||
			!Number.isFinite(defaults.guidance) ||
			defaults.guidance < 0 ||
			!Number.isSafeInteger(defaults.seed) ||
			defaults.seed < -1 ||
			![defaults.sampler, defaults.scheduler].every((value) => typeof value === "string" && value.trim())
		)
			throw new Error(`Invalid image recipe defaults for ${id}`)
	}
	const styles = JSON.parse(readFolderPlaybookFile("generate-clara-image", "styles.json").content) as ImageStyle[]
	if (
		!Array.isArray(styles) ||
		styles.some(
			(style) =>
				![style.id, style.name, style.trigger, style.filename].every(
					(value) => typeof value === "string" && value.trim(),
				) ||
				!/^krea2_[a-z0-9_]+\.safetensors$/.test(style.filename) ||
				(style.default_strength !== undefined &&
					(typeof style.default_strength !== "number" ||
						!Number.isFinite(style.default_strength) ||
						style.default_strength < 0 ||
						style.default_strength > 2)),
		) ||
		new Set(styles.map((style) => style.id)).size !== styles.length
	)
		throw new Error("Invalid image style catalog")
	return { recipe, styles, recipeSha256: createHash("sha256").update(source).digest("hex") }
}
