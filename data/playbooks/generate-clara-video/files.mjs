import { readFileSync, writeFileSync } from "node:fs"
import { createHash, randomInt } from "node:crypto"

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8")
const wanKeys = [
	"start_frame",
	"end_frame",
	"fps",
	"frames",
	"switch_step",
	"guidance_high",
	"guidance_low",
	"shift_high",
	"shift_low",
	"sampler_high",
	"sampler_low",
	"scheduler_high",
	"scheduler_low",
	"tiled_vae",
	"tile_size",
	"tile_overlap",
	"temporal_size",
	"temporal_overlap",
]
const minimaxKeys = [
	"reference_images",
	"reference_videos",
	"reference_audios",
	"include_reference_video_audio",
	"reference_image_size",
]
const output = (name, value) => {
	const json = JSON.stringify(value)
	writeFileSync(name, json)
	process.stdout.write(json)
}

switch (process.env.OPERATION) {
	case "prepare": {
		const source = read("./recipe.json"),
			recipe = JSON.parse(source)
		const schema = JSON.parse(read("./tools.json")).generate_video.function.parameters.properties
		const args = {}
		for (const [key, property] of Object.entries(schema)) {
			const text = process.env[key]
			if (text === undefined) continue
			if (property.type === "boolean") {
				const value = text.trim().toLowerCase()
				if (["true", "yes", "on", "1"].includes(value)) args[key] = true
				else if (["false", "no", "off", "0"].includes(value)) args[key] = false
				else throw new Error(`Invalid ${key}`)
			} else if (["object", "array"].includes(property.type)) args[key] = JSON.parse(text)
			else if (["integer", "number"].includes(property.type)) {
				if (!text.trim()) throw new Error(`Invalid ${key}`)
				args[key] = Number(text)
			} else args[key] = text
		}
		if (!args.prompt?.trim()) throw new Error("Video prompt must not be empty")
		const model = args.model ?? recipe.default_model
		if (!recipe.models[model]) throw new Error(`Unknown video model: ${model}`)
		const settings = { ...recipe.models[model], ...args, model }
		for (const key of ["width", "height", "steps", "guidance", "seed", "include_audio"])
			if (settings[key] === undefined) throw new Error(`Video recipe requires ${key} for ${model}`)
		for (const [key, value] of Object.entries(settings)) {
			const property = schema[key]
			if (!property) throw new Error(`Unsupported video option: ${key}`)
			const { type, minimum, maximum, enum: choices } = property
			if (["integer", "number"].includes(type)) {
				if (
					!Number.isFinite(value) ||
					(type === "integer" && !Number.isSafeInteger(value)) ||
					value < minimum ||
					value > maximum
				)
					throw new Error(`Invalid ${key}`)
			} else if (type === "array") {
				if (
					!Array.isArray(value) ||
					value.some((v) => typeof v !== "string" || !v.trim()) ||
					value.length > property.maxItems
				)
					throw new Error(`Invalid ${key}`)
			} else if (type === "object") {
				if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${key}`)
			} else if (typeof value !== type || (type === "string" && !value.trim() && key !== "negative_prompt"))
				throw new Error(`Invalid ${key}`)
			if (choices && !choices.includes(value)) throw new Error(`Invalid ${key}`)
		}
		const wan = model === "wan-remix",
			multiple = wan ? 16 : 32
		for (const key of ["width", "height"])
			if (settings[key] % multiple) throw new Error(`${key} must be a multiple of ${multiple}`)
		for (const key of wan ? minimaxKeys : wanKeys)
			if (args[key] !== undefined) throw new Error(`${key} requires ${wan ? "MiniMax" : "WAN"}`)
		if (wan) {
			if (settings.include_audio !== false) throw new Error("WAN has no audio output")
			if (settings.steps < 2) throw new Error("WAN requires at least two steps")
			const fps = settings.fps
			const frames =
				args.frames ??
				(args.duration_seconds === undefined
					? settings.frames
					: Math.max(1, Math.round((args.duration_seconds * fps - 1) / 4) * 4 + 1))
			if (!Number.isInteger(frames) || frames < 1 || frames > 16381 || frames % 4 !== 1)
				throw new Error("WAN frames must be 4k+1")
			settings.frames = frames
			settings.duration_seconds = frames / fps
			settings.switch_step ??= Math.floor(settings.steps / 2)
			if (settings.switch_step >= settings.steps) throw new Error("Invalid switch_step")
			if (settings.tile_overlap >= settings.tile_size || settings.temporal_overlap >= settings.temporal_size)
				throw new Error("VAE overlap must be smaller than tile size")
		} else {
			const duration = settings.duration_seconds
			if (duration < 1 || duration > 15 || Math.abs(duration * 24 - Math.round(duration * 24)) > 1e-6)
				throw new Error("MiniMax duration must be 1-15 seconds in whole 24fps frames")
			if (
				["reference_images", "reference_videos", "reference_audios"].reduce(
					(n, key) => n + (settings[key]?.length ?? 0),
					0,
				) > 12
			)
				throw new Error("MiniMax supports at most 12 reference files total")
		}
		const entities = args.entities ?? recipe.default_subjects
		if (!Array.isArray(entities) || entities.some((name) => typeof name !== "string" || !name.trim()))
			throw new Error("entities must be visual-identity subject names or []")
		const requestedSeed = settings.seed
		if (settings.seed === -1) settings.seed = randomInt(2147483648)
		output("request.json", {
			args: settings,
			model,
			entities: [...new Set(entities)],
			recipe,
			recipe_sha256: createHash("sha256").update(source).digest("hex"),
			requested_seed: requestedSeed,
			start_frame_prompt: args.start_frame_prompt ?? args.prompt,
			start_frame_options: {
				width: Math.max(64, Math.ceil(settings.width / 32) * 32),
				height: Math.max(64, Math.ceil(settings.height / 32) * 32),
				...args.start_frame_options,
			},
		})
		break
	}
	case "compose": {
		const request = JSON.parse(process.env.REQUEST)
		const identities = JSON.parse(process.env.IDENTITIES)
		const source = JSON.parse(process.env.VIDEO_SOURCE ?? "null")
		const {
			entities: _entities,
			start_frame_prompt: _prompt,
			start_frame_options: _options,
			...args
		} = request.args
		if (process.env.START_FRAME) args.start_frame = process.env.START_FRAME
		const hasVisualReference =
			args.start_frame || [args.reference_images, args.reference_videos].some((value) => value?.length)
		if (!Array.isArray(identities) || identities.length !== (hasVisualReference ? 0 : request.entities.length))
			throw new Error("Identity count differs from the frozen video request")
		const descriptions = identities.map((identity) => {
			if (
				typeof identity.subject !== "string" ||
				!identity.subject.trim() ||
				typeof identity.description !== "string" ||
				!identity.description.trim()
			)
				throw new Error("Invalid text identity")
			return identity.description
		})
		args.prompt = [...descriptions, args.prompt].join("\n\n")
		const savedStyles = source?.styles ?? (source?.style ? [source.style] : [])
		const styles =
			request.model === "wan-remix" &&
			["generate_image", "edit_image"].includes(source?.tool) &&
			Array.isArray(savedStyles)
				? savedStyles
				: []
		const sourceStyles = styles
			.filter(
				(style) =>
					style &&
					typeof style.id === "string" &&
					style.id.trim() &&
					style.id !== "none" &&
					Number.isFinite(style.strength) &&
					style.strength > 0,
			)
			.map((style) => ({ ...style, asset_id: source.asset_id }))
		const triggers = [
			...new Set(
				sourceStyles
					.flatMap((style) => style.triggers ?? (style.trigger ? [style.trigger] : []))
					.filter((trigger) => typeof trigger === "string" && trigger.trim()),
			),
		]
		for (const trigger of triggers)
			args.prompt = `${args.prompt
				.split("\n")
				.filter((line) => line.trim() !== trigger.trim())
				.join("\n")
				.trimEnd()}\n\n${trigger}`

		if (args.prompt.length > 16000) throw new Error("Combined prompt must be at most 16000 characters")
		args.provenance = {
			identities,
			video_recipe: request.recipe,
			video_recipe_sha256: request.recipe_sha256,
			requested_seed: request.requested_seed,
			...(sourceStyles.length ? { start_frame_styles: sourceStyles } : {}),
		}
		output("generation-request.json", { ...args, parameters: { ...args, entities: request.entities } })
		break
	}
	default:
		throw new Error("Unknown video playbook file operation")
}
