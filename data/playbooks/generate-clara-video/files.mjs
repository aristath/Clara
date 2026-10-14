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
		for (const key of ["identity", "style", "anatomy", "motion"])
			if (typeof profile[key] !== "string" || !profile[key].trim()) throw new Error(`Invalid profile.${key}`)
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
		const request = { prompt, profile, settings }
		writeFileSync("request.json", JSON.stringify(request))
		process.stdout.write(JSON.stringify(request))
		break
	}
	case "compose": {
		const request = JSON.parse(process.env.REQUEST)
		const images = JSON.parse(process.env.REFERENCES)
		const settingImages = JSON.parse(process.env.SETTING_REFERENCES)
		if (
			!Array.isArray(images) ||
			images.length !== 3 ||
			images.some((image) => typeof image?.id !== "string" || !image.id) ||
			new Set(images.map((image) => image.id)).size !== 3
		)
			throw new Error("Video generation requires exactly three distinct identity reference images")
		if (!Array.isArray(settingImages) || settingImages.length > 1)
			throw new Error("Video generation accepts at most one home setting reference image")
		const references = [...images, ...settingImages]
		if (
			references.some((image) => typeof image?.id !== "string" || !image.id) ||
			new Set(references.map((image) => image.id)).size !== references.length
		)
			throw new Error("Video references must contain distinct image IDs")
		const { profile } = request
		const identity = profile.identity.split("<Picture 1>").join("<Picture 1>, <Picture 2> and <Picture 3>")
		const sections = [
			identity,
			`Action and setting: ${request.prompt}`,
			profile.style,
			profile.anatomy,
			profile.motion,
		]
		if (settingImages.length)
			sections.push(
				"<Picture 4>: Environment reference for Clara's home. Use the relevant room or garden, furnishings, materials and spatial arrangement for the requested scene. Place Clara naturally in this environment, following the requested action and camera framing. This image establishes the setting, not Clara's face or appearance; do not turn the references into additional subjects, panels or a collage, or use it as the opening frame. The reference does not prescribe the camera composition. Preserve the environment consistently throughout the clip.",
			)
		const args = {
			...request.settings,
			prompt: sections.join("\n\n"),
			reference_images: references.map((image) => image.id),
		}
		if (args.prompt.length > 16000) throw new Error("Combined prompt must be at most 16000 characters")
		writeFileSync("generation-request.json", JSON.stringify(args))
		process.stdout.write(JSON.stringify(args))
		break
	}
	default:
		throw new Error("Unknown video playbook file operation")
}
