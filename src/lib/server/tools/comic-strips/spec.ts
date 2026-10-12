import { optionalBooleanArg, optionalFiniteNumberArg, optionalStringArg, requiredStringArg } from "../types"

export interface ComicCharacter {
	id: string
	description: string
	reference_asset_id?: string
}
export interface ComicScene {
	id: string
	type: "picture" | "animation"
	prompt?: string
	asset_id?: string
	character?: string
	caption?: string
	duration_seconds?: number
	include_audio?: boolean
	narration?: { text?: string; asset_id?: string; instructions?: string; language?: string }
}
export interface ComicPlan {
	title: string
	style?: string
	setting?: string
	characters: ComicCharacter[]
	scenes: ComicScene[]
}
function object(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`)
	return value as Record<string, unknown>
}
function keys(value: Record<string, unknown>, allowed: string[], field: string) {
	if (Object.keys(value).some((key) => !allowed.includes(key)))
		throw new Error(`${field} contains an unsupported option`)
}
function text(value: unknown, field: string, max: number, required = false): string | undefined {
	const result = (required ? requiredStringArg(value, field) : optionalStringArg(value, field))?.trim()
	if (result && result.length > max) throw new Error(`${field} exceeds ${max} characters`)
	if (required && !result) throw new Error(`${field} must not be empty`)
	if (result === "") return undefined
	return result
}
function id(value: unknown, field: string): string {
	const result = text(value, field, 64, true)!
	if (!/^[a-zA-Z0-9_-]+$/.test(result))
		throw new Error(`${field} must contain only letters, digits, underscores or hyphens`)
	return result
}
export function parseComicPlan(args: Record<string, unknown>): ComicPlan {
	keys(args, ["title", "style", "setting", "characters", "scenes"], "strip")
	if (Buffer.byteLength(JSON.stringify(args)) > 128 * 1024) throw new Error("Strip plan exceeds 128 KiB")
	const characters: ComicCharacter[] = []
	if (args.characters !== undefined) {
		if (!Array.isArray(args.characters) || args.characters.length > 12)
			throw new Error("characters must be an array of at most 12 characters")
		for (const value of args.characters) {
			const raw = object(value, "character")
			keys(raw, ["id", "description", "reference_asset_id"], "character")
			const name = id(raw.id, "character.id")
			if (name === "clara" || characters.some((character) => character.id === name))
				throw new Error("Character IDs must be unique; clara is reserved")
			characters.push({
				id: name,
				description: text(raw.description, "character.description", 2000, true)!,
				reference_asset_id: text(raw.reference_asset_id, "character.reference_asset_id", 100),
			})
		}
	}
	if (!Array.isArray(args.scenes) || !args.scenes.length || args.scenes.length > 32)
		throw new Error("scenes must contain 1-32 scenes")
	const scenes = args.scenes.map((value): ComicScene => {
		const raw = object(value, "scene")
		keys(
			raw,
			[
				"id",
				"type",
				"prompt",
				"asset_id",
				"character",
				"caption",
				"duration_seconds",
				"include_audio",
				"narration",
			],
			"scene",
		)
		const sceneId = id(raw.id, "scene.id")
		if (raw.type !== "picture" && raw.type !== "animation")
			throw new Error("scene.type must be picture or animation")
		const prompt = text(raw.prompt, "scene.prompt", 8000)
		const asset = text(raw.asset_id, "scene.asset_id", 100)
		if (!!prompt === !!asset) throw new Error("Each scene needs exactly one of prompt or asset_id")
		const character = text(raw.character, "scene.character", 64)
		if (character && character !== "clara" && !characters.some((item) => item.id === character))
			throw new Error(`Unknown character: ${character}`)
		const duration = optionalFiniteNumberArg(raw.duration_seconds, "scene.duration_seconds")
		if (duration !== undefined && (duration < 1 || duration > (raw.type === "animation" && !asset ? 10 : 300)))
			throw new Error("Scene duration is out of range")
		if (
			raw.type === "animation" &&
			!asset &&
			duration !== undefined &&
			Math.abs(duration * 24 - Math.round(duration * 24)) > 1e-6
		)
			throw new Error("Animation duration must represent whole frames at 24 fps")
		if (raw.type === "picture" && raw.include_audio !== undefined)
			throw new Error("include_audio applies only to animations")
		if (asset && (character || raw.include_audio !== undefined))
			throw new Error("Reused assets do not accept character or include_audio overrides")
		let narration: ComicScene["narration"]
		if (raw.narration !== undefined) {
			const audio = object(raw.narration, "narration")
			keys(audio, ["text", "asset_id", "instructions", "language"], "narration")
			const speech = text(audio.text, "narration.text", 2000)
			const existing = text(audio.asset_id, "narration.asset_id", 100)
			if (!!speech === !!existing) throw new Error("Narration needs exactly one of text or asset_id")
			if (existing && (audio.instructions !== undefined || audio.language !== undefined))
				throw new Error("Reused narration cannot have generation instructions")
			narration = {
				text: speech,
				asset_id: existing,
				instructions: text(audio.instructions, "narration.instructions", 1000),
				language: text(audio.language, "narration.language", 64),
			}
		}
		return {
			id: sceneId,
			type: raw.type,
			prompt,
			asset_id: asset,
			character,
			caption: text(raw.caption, "scene.caption", 2000),
			duration_seconds: duration,
			include_audio:
				raw.type === "animation" && !asset
					? (optionalBooleanArg(raw.include_audio, "scene.include_audio") ?? true)
					: undefined,
			narration,
		}
	})
	if (new Set(scenes.map((scene) => scene.id)).size !== scenes.length) throw new Error("Scene IDs must be unique")
	return {
		title: text(args.title, "title", 200, true)!,
		style: text(args.style, "style", 4000),
		setting: text(args.setting, "setting", 2000),
		characters,
		scenes,
	}
}
