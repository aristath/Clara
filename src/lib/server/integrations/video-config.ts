import { createHash } from "node:crypto"
import { readFolderPlaybookFile } from "../playbooks/folder-files"

import { mediaQuery } from "../chat/media-engine"

export type VideoModelId = "wan-remix" | "minimax-h3"
export function videoConfiguration() {
	return mediaQuery<{
		models: Record<VideoModelId, { model: string; encoder: string }>
		options: string[]
	}>({ op: "video-config" })
}
export function readVideoRecipe() {
	const { models, options } = videoConfiguration()
	const source = readFolderPlaybookFile("generate-clara-video", "recipe.json").content
	const recipe = JSON.parse(source) as {
		default_model: VideoModelId
		default_subjects: string[]
		models: Record<VideoModelId, Record<string, unknown>>
	}
	if (!Object.hasOwn(models, recipe.default_model) || !recipe.models?.[recipe.default_model])
		throw new Error("Video recipe requires a supported default_model and its generation defaults")
	return { models, options, recipe, recipeSha256: createHash("sha256").update(source).digest("hex") }
}
