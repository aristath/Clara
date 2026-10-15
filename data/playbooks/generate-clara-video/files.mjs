import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

function number(name, fallback, min, max, integer = true) {
	const raw = process.env[name]
	const value = raw === undefined || !raw.trim() ? fallback : Number(raw)
	if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
		throw new Error(`${name} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`)
	return value
}
function audio() {
	const raw = process.env.include_audio
	if (raw === undefined || !raw.trim()) return true
	if (raw.trim() === "true") return true
	if (raw.trim() === "false") return false
	throw new Error("include_audio must be true or false")
}
switch (process.env.OPERATION) {
	case "prepare": {
		const prompt = process.env.prompt
		if (!prompt?.trim()) throw new Error("Video prompt must not be empty")
		const profile = JSON.parse(
			readFileSync(join(process.env.CLARA_APP_ROOT, "data/video/clara-visual-profile.json"), "utf8"),
		)
		if (!Number.isInteger(profile.version) || profile.version < 1 || !profile.defaults)
			throw new Error("Invalid Clara visual profile")

		const settings = {
			duration_seconds: number("duration_seconds", profile.defaults.duration_seconds, 1, 15, false),
			width: number("width", profile.defaults.width, 32, 16384),
			height: number("height", profile.defaults.height, 32, 16384),
			include_audio: audio(),
			steps: number("steps", profile.defaults.steps, 1, 10000),
		}
		if (settings.width % 32 || settings.height % 32) throw new Error("Dimensions must be multiples of 32")
		if (Math.abs(settings.duration_seconds * 24 - Math.round(settings.duration_seconds * 24)) > 1e-6)
			throw new Error("Duration must represent a whole number of frames at 24 fps")
		for (const [key, min, max, integer] of [
			["guidance", 0, 100, false],
			["seed", 0, Number.MAX_SAFE_INTEGER, true],
		])
			if (process.env[key]?.trim()) settings[key] = number(key, undefined, min, max, integer)
		for (const key of ["negative_prompt", "sampler", "scheduler", "reference_image_size"])
			if (process.env[key]?.trim()) settings[key] = process.env[key]
		if (settings.reference_image_size && !["match", "max"].includes(settings.reference_image_size))
			throw new Error("reference_image_size must be match or max")
		const request = {
			prompt,
			settings,
			style: process.env.style?.trim() || "clara-anime",
			count: process.env.count?.trim() || "2",
			...(process.env.entities === undefined ? {} : { entities: JSON.parse(process.env.entities) }),
		}
		writeFileSync("request.json", JSON.stringify(request))
		process.stdout.write(JSON.stringify(request))
		break
	}
	case "compose": {
		const request = JSON.parse(process.env.REQUEST)
		const plan = JSON.parse(process.env.REFERENCE_PLAN)
		if (
			!Array.isArray(plan.reference_ids) ||
			plan.reference_ids.length > 9 ||
			new Set(plan.reference_ids).size !== plan.reference_ids.length
		)
			throw new Error("Invalid video reference plan")
		const args = { ...request.settings, prompt: plan.prompt, reference_images: plan.reference_ids }
		writeFileSync("generation-request.json", JSON.stringify(args))
		process.stdout.write(JSON.stringify(args))
		break
	}

	default:
		throw new Error("Unknown video playbook file operation")
}
