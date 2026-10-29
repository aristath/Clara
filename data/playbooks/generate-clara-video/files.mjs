import { readFileSync, writeFileSync } from "node:fs"

switch (process.env.OPERATION) {
	case "prepare": {
		const prompt = process.env.prompt
		if (!prompt?.trim()) throw new Error("Video prompt must not be empty")
		const recipe = JSON.parse(readFileSync(new URL("./recipe.json", import.meta.url), "utf8"))
		const entities = process.env.entities === undefined ? recipe.default_subjects : JSON.parse(process.env.entities)
		if (!Array.isArray(entities) || entities.some((name) => typeof name !== "string" || !name.trim()))
			throw new Error("entities must be an array of visual-identity subjects, or []")
		if (process.env.count !== undefined)
			throw new Error("count is retired: visual-identity returns text, not seed images")
		const args = { prompt }
		for (const key of [
			"model",
			"start_frame",
			"end_frame",
			"negative_prompt",
			"sampler",
			"scheduler",
			"reference_image_size",
			"sampler_high",
			"sampler_low",
			"scheduler_high",
			"scheduler_low",
		])
			if (process.env[key] !== undefined) args[key] = process.env[key]
		for (const key of [
			"width",
			"height",
			"duration_seconds",
			"frames",
			"fps",
			"steps",
			"seed",
			"guidance",
			"guidance_high",
			"guidance_low",
			"switch_step",
			"shift_high",
			"shift_low",
			"tile_size",
			"tile_overlap",
			"temporal_size",
			"temporal_overlap",
		])
			if (process.env[key] !== undefined) {
				const value = Number(process.env[key])
				if (!process.env[key].trim() || !Number.isFinite(value)) throw new Error(`Invalid ${key}`)
				args[key] = value
			}
		for (const key of ["include_audio", "include_reference_video_audio", "tiled_vae", "nsfw"])
			if (process.env[key] !== undefined) {
				if (!["true", "false"].includes(process.env[key])) throw new Error(`${key} must be true or false`)
				args[key] = process.env[key] === "true"
			}
		for (const key of ["reference_images", "reference_videos", "reference_audios"])
			if (process.env[key] !== undefined) args[key] = JSON.parse(process.env[key])
		const model = args.model ?? recipe.default_model
		if (!recipe.models[model]) throw new Error(`Unknown video model: ${model}`)
		args.model = model
		const effective = { ...recipe.models[model], ...args }
		for (const key of ["width", "height"])
			if (
				!Number.isInteger(effective[key]) ||
				effective[key] < (model === "wan-remix" ? 16 : 32) ||
				effective[key] > 16384 ||
				effective[key] % (model === "wan-remix" ? 16 : 32)
			)
				throw new Error(`${key} must be a multiple of ${model === "wan-remix" ? 16 : 32} up to 16384`)
		if (
			!Number.isInteger(effective.steps) ||
			effective.steps < (model === "wan-remix" ? 2 : 1) ||
			effective.steps > 10000
		)
			throw new Error("Invalid steps")
		if (!Number.isSafeInteger(effective.seed) || effective.seed < -1) throw new Error("Invalid seed")
		if (args.duration_seconds !== undefined && args.duration_seconds <= 0)
			throw new Error("Invalid duration_seconds")
		if (model === "wan-remix") {
			if (effective.include_audio !== false) throw new Error("WAN has no audio output")
			if (
				args.frames !== undefined &&
				(!Number.isInteger(args.frames) || args.frames < 1 || args.frames > 16381 || args.frames % 4 !== 1)
			)
				throw new Error("WAN frames must be 4k+1")
			if (
				args.switch_step !== undefined &&
				(!Number.isInteger(args.switch_step) || args.switch_step < 1 || args.switch_step >= effective.steps)
			)
				throw new Error("Invalid switch_step")
			for (const key of [
				"reference_images",
				"reference_videos",
				"reference_audios",
				"reference_image_size",
				"include_reference_video_audio",
			])
				if (args[key] !== undefined) throw new Error(`${key} is MiniMax-only`)
		} else {
			if (
				effective.duration_seconds < 1 ||
				effective.duration_seconds > 15 ||
				Math.abs(effective.duration_seconds * 24 - Math.round(effective.duration_seconds * 24)) > 1e-6
			)
				throw new Error("MiniMax duration must be 1-15 seconds in whole 24fps frames")
			for (const key of [
				"start_frame",
				"end_frame",
				"frames",
				"fps",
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
			])
				if (args[key] !== undefined) throw new Error(`${key} requires WAN`)
		}
		const startFrameOptions = JSON.parse(process.env.start_frame_options ?? "{}")
		if (!startFrameOptions || typeof startFrameOptions !== "object" || Array.isArray(startFrameOptions))
			throw new Error("start_frame_options must be a JSON object of image-generation inputs")
		const request = {
			args,
			model,
			entities: [...new Set(entities)],
			start_frame_prompt: process.env.start_frame_prompt ?? prompt,
			start_frame_options: {
				width: Math.max(64, Math.ceil(effective.width / 32) * 32),
				height: Math.max(64, Math.ceil(effective.height / 32) * 32),
				...startFrameOptions,
			},
		}
		writeFileSync("request.json", JSON.stringify(request))
		process.stdout.write(JSON.stringify(request))
		break
	}
	case "compose": {
		const request = JSON.parse(process.env.REQUEST)
		const identities = JSON.parse(process.env.IDENTITIES)
		const hasVisualReference =
			process.env.START_FRAME ||
			request.args.start_frame ||
			[request.args.reference_images, request.args.reference_videos].some((value) => value?.length)
		if (!Array.isArray(identities) || identities.length !== (hasVisualReference ? 0 : request.entities.length))
			throw new Error("Identity count differs from the frozen video request")
		const args = {
			...request.args,
			identities,
			...(process.env.START_FRAME ? { start_frame: process.env.START_FRAME } : {}),
		}
		writeFileSync("generation-request.json", JSON.stringify(args))
		process.stdout.write(JSON.stringify(args))
		break
	}
	default:
		throw new Error("Unknown video playbook file operation")
}
