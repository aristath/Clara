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
		const request = { prompt, style, instructions: preset.instructions }
		writeFileSync("request.json", JSON.stringify(request))
		process.stdout.write(JSON.stringify(request))
		break
	}
	case "compose": {
		const request = JSON.parse(process.env.REQUEST)
		const paths = JSON.parse(process.env.REFERENCE_PATHS)
		if (
			!Array.isArray(paths) ||
			![3, 4].includes(paths.length) ||
			paths.some((path) => typeof path !== "string" || !path) ||
			new Set(paths).size !== paths.length
		)
			throw new Error("Invalid identity reference paths")
		const references = paths
			.slice(0, 3)
			.map(
				(_, index) =>
					`<image${index + 1}>: Identity reference for the same person, Clara. Preserve her recognizable face and defining appearance. Follow the requested scene, pose and expression; these references are not additional subjects, panels, or a layout to copy.`,
			)
		const setting =
			paths.length === 4
				? "\n\nHome setting reference image:\n<image4>: Environment reference for Clara's home. Use the relevant room or garden, furnishings, materials and spatial arrangement for the requested scene. Place Clara naturally in this environment, following the requested action and camera framing. This image establishes the setting, not Clara's face or appearance; do not turn the references into additional subjects, panels or a collage. The reference does not prescribe the camera composition."
				: ""
		const args = {
			prompt:
				request.prompt +
				"\n\nStyle instructions:\n" +
				request.instructions +
				"\n\nIdentity reference images:\n" +
				references.join("\n") +
				setting,
			reference_paths: paths,
			filename: `clara-${process.env.RUN_ID}.png`,
			alt: "Generated image of Clara",
		}
		writeFileSync("generation-request.json", JSON.stringify(args))
		process.stdout.write(JSON.stringify(args))
		break
	}
	default:
		throw new Error("Unknown image playbook file operation")
}
