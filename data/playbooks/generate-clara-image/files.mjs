import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

switch (process.env.OPERATION) {
	case "prepare": {
		const prompt = process.env.SCENE
		if (!prompt?.trim()) throw new Error("Image prompt must not be empty")
		const style = process.env.STYLE?.trim() || "clara-anime"
		if (!/^[a-z][a-z0-9-]*$/.test(style)) throw new Error(`Unknown image style preset: ${style}`)
		let preset
		try {
			preset = JSON.parse(
				readFileSync(join(process.env.CLARA_APP_ROOT, "data/image-styles", `${style}.json`), "utf8"),
			)
		} catch (error) {
			if (error.code === "ENOENT") throw new Error(`Unknown image style preset: ${style}`, { cause: error })
			throw error
		}
		if (preset.id !== style || typeof preset.instructions !== "string" || !preset.instructions.trim())
			throw new Error("Invalid image style preset")
		const request = {
			prompt,
			style,
			count: process.env.count?.trim() || "2",
			...(process.env.entities === undefined ? {} : { entities: JSON.parse(process.env.entities) }),
		}
		writeFileSync("request.json", JSON.stringify(request))
		process.stdout.write(JSON.stringify(request))
		break
	}
	case "compose": {
		const plan = JSON.parse(process.env.REFERENCE_PLAN)
		const paths = JSON.parse(process.env.REFERENCE_PATHS)
		if (
			!Array.isArray(paths) ||
			paths.length !== plan.reference_ids.length ||
			paths.length > 10 ||
			paths.some((path) => typeof path !== "string" || !path)
		)
			throw new Error("Invalid generation reference paths")
		const args = {
			prompt: plan.prompt,
			reference_paths: paths,
			filename: `${plan.filename_prefix}-${process.env.RUN_ID}.png`,
			alt: plan.alt,
		}
		writeFileSync("generation-request.json", JSON.stringify(args))
		process.stdout.write(JSON.stringify(args))
		break
	}

	default:
		throw new Error("Unknown image playbook file operation")
}
