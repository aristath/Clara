import { optionalBooleanArg, optionalFiniteNumberArg, optionalStringArg, requiredStringArg } from "../types"

export interface ComicCharacter {
	id: string
	description: string
	reference_asset_id?: string
}
export interface ComicReference {
	scene_id?: string
	asset_id?: string
	frame?: "first" | "last"
	purpose?: string
}
export interface ComicScene {
	id: string
	type: "picture" | "animation"
	prompt?: string
	description?: string
	asset_id?: string
	character?: string
	characters?: string[]
	caption?: string
	duration_seconds?: number
	include_audio?: boolean
	include_reference_video_audio?: boolean
	references?: ComicReference[]
	narration?: {
		text?: string
		asset_id?: string
		instructions?: string
		voice_description?: string
		voice?: string
		mode?: "design" | "custom"
	}
}
export interface ComicPlan {
	title: string
	style?: string
	setting?: string
	characters: ComicCharacter[]
	scenes: ComicScene[]
}
export interface ComicRequest {
	story: string
	title?: string
	style?: string
	asset_ids?: string[]
	reuse_from?: string
	include_audio?: boolean
}
export function numberedSceneCount(story: string): number | undefined {
	const numbers = [...story.replaceAll("\\n", "\n").matchAll(/(?:^|\s)(\d+)[.)]\s+/g)].map((match) =>
		Number(match[1]),
	)
	return numbers.length && numbers.every((number, index) => number === index + 1) ? numbers.length : undefined
}
export function parseComicRequest(args: Record<string, unknown>): ComicRequest {
	const allowed = ["story", "title", "style", "asset_ids", "reuse_from", "include_audio"]
	const unknown = Object.keys(args).filter((key) => !allowed.includes(key))
	if (unknown.length)
		throw new Error(
			`Unknown comic-strip fields: ${unknown.join(", ")}. Use {story: "Describe the scenes in order"}. The story worker builds the scene plan; do not supply scenes or character here.`,
		)
	if (
		args.asset_ids !== undefined &&
		(!Array.isArray(args.asset_ids) ||
			args.asset_ids.length > 32 ||
			args.asset_ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 100))
	)
		throw new Error("asset_ids must contain at most 32 owned media asset IDs")
	return {
		story: text(args.story, "story", 16000, true)!,
		title: text(args.title, "title", 200),
		style: text(args.style, "style", 4000),
		asset_ids: args.asset_ids as string[] | undefined,
		reuse_from: text(args.reuse_from, "reuse_from", 100),
		include_audio: optionalBooleanArg(args.include_audio, "include_audio"),
	}
}
function object(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`)
	return value as Record<string, unknown>
}
function keys(value: Record<string, unknown>, allowed: string[], field: string) {
	const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
	if (unknown.length)
		throw new Error(`${field}: unsupported fields ${unknown.join(", ")}. Allowed: ${allowed.join(", ")}`)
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
			// Clara is supplied by the runtime; a redundant model definition cannot override her identity.
			if (name === "clara") continue
			if (characters.some((character) => character.id === name)) throw new Error("Character IDs must be unique")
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
				"description",
				"asset_id",
				"character",
				"characters",
				"caption",
				"duration_seconds",
				"include_audio",
				"include_reference_video_audio",
				"references",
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
		if (
			raw.characters !== undefined &&
			(!Array.isArray(raw.characters) ||
				raw.characters.length > 12 ||
				raw.characters.some(
					(name) =>
						typeof name !== "string" || (name !== "clara" && !characters.some((item) => item.id === name)),
				))
		)
			throw new Error("scene.characters must list declared character IDs (clara is automatic)")
		if (character && raw.characters !== undefined) throw new Error("Use scene.characters or character, not both")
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
		if (
			raw.type === "picture" &&
			(raw.include_audio !== undefined || raw.include_reference_video_audio !== undefined)
		)
			throw new Error("Audio generation options apply only to animations")
		if (
			asset &&
			(character ||
				raw.include_audio !== undefined ||
				raw.include_reference_video_audio !== undefined ||
				raw.references !== undefined)
		)
			throw new Error("Reused assets do not accept generation overrides")
		let references: ComicReference[] | undefined
		if (raw.references !== undefined) {
			if (!Array.isArray(raw.references) || raw.references.length > 12)
				throw new Error("scene.references must be an array of at most 12 references")
			references = raw.references.map((value) => {
				const ref = object(value, "reference")
				keys(ref, ["scene_id", "asset_id", "frame", "purpose"], "reference")
				const source = ref.scene_id === undefined ? undefined : id(ref.scene_id, "reference.scene_id")
				const assetId = text(ref.asset_id, "reference.asset_id", 100)
				if (!!source === !!assetId) throw new Error("Each reference needs exactly one of scene_id or asset_id")
				if (ref.frame !== undefined && ref.frame !== "first" && ref.frame !== "last")
					throw new Error("reference.frame must be first or last")
				return {
					scene_id: source,
					asset_id: assetId,
					frame: ref.frame,
					purpose: text(ref.purpose, "reference.purpose", 1000),
				}
			})
		}
		let narration: ComicScene["narration"]
		if (raw.narration !== undefined) {
			const audio = object(raw.narration, "narration")
			keys(audio, ["text", "asset_id", "instructions", "voice_description", "voice", "mode"], "narration")
			const speech = text(audio.text, "narration.text", 2000)
			const existing = text(audio.asset_id, "narration.asset_id", 100)
			if (!!speech === !!existing) throw new Error("Narration needs exactly one of text or asset_id")
			if (
				existing &&
				["instructions", "voice_description", "voice", "mode"].some((key) => audio[key] !== undefined)
			)
				throw new Error("Reused narration cannot have generation instructions")
			if (audio.mode !== undefined && audio.mode !== "design" && audio.mode !== "custom")
				throw new Error("Narration mode must be design or custom")
			if (audio.voice !== undefined && audio.mode !== "custom")
				throw new Error("Narration voice requires custom mode")
			if (audio.voice_description !== undefined && audio.mode === "custom")
				throw new Error("Narration voice_description requires design mode")
			narration = {
				text: speech,
				asset_id: existing,
				mode: audio.mode,
				instructions: text(audio.instructions, "narration.instructions", 1000),
				voice_description: text(audio.voice_description, "narration.voice_description", 1000),
				voice: text(audio.voice, "narration.voice", 100),
			}
		}
		return {
			id: sceneId,
			type: raw.type,
			prompt,
			description: text(raw.description, "scene.description", 8000),
			asset_id: asset,
			character,
			characters: raw.characters as string[] | undefined,
			caption: text(raw.caption, "scene.caption", 2000),
			duration_seconds: duration,
			include_audio:
				raw.type === "animation" && !asset
					? (optionalBooleanArg(raw.include_audio, "scene.include_audio") ?? true)
					: undefined,
			include_reference_video_audio: optionalBooleanArg(
				raw.include_reference_video_audio,
				"scene.include_reference_video_audio",
			),
			references,
			narration,
		}
	})
	if (new Set(scenes.map((scene) => scene.id)).size !== scenes.length) throw new Error("Scene IDs must be unique")
	for (const [index, scene] of scenes.entries()) {
		for (const ref of scene.references ?? []) {
			if (!ref.scene_id) continue
			const previous = scenes.slice(0, index).find((item) => item.id === ref.scene_id)
			if (!previous) throw new Error(`Reference ${ref.scene_id} must name an earlier scene`)
			if (ref.frame && previous.type !== "animation")
				throw new Error("Frame selection requires an animation reference")
			if (scene.type === "picture" && previous.type === "animation" && !ref.frame)
				throw new Error("Picture scenes require frame=first or last for animation references")
		}
	}
	return {
		title: text(args.title, "title", 200, true)!,
		style: text(args.style, "style", 4000),
		setting: text(args.setting, "setting", 2000),
		characters,
		scenes,
	}
}
