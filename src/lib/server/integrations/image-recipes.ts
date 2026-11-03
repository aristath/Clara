import { readFolderPlaybookFile } from "../playbooks/folder-files"

export interface ImageDefaults {
	filename: string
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
		default_model: string
		default_style: string | null
		explicit?: boolean
		default_subjects: string[]
		default_adapters: string[]
		style_strength: number
		reid_strength: number
		models: Record<string, ImageDefaults>
	}
	const styles = JSON.parse(readFolderPlaybookFile("generate-clara-image", "styles.json").content) as ImageStyle[]
	const adapters = JSON.parse(readFolderPlaybookFile("generate-clara-image", "adapters.json").content) as {
		id: string
		name: string
		filename: string
		strength: number
	}[]
	return { recipe, styles, adapters }
}
