import { readFileSync, writeFileSync } from "node:fs"

switch (process.env.OPERATION) {
	case "prepare": {
		const prompt = process.env.prompt
		if (!prompt?.trim()) throw new Error("Image prompt must not be empty")
		const recipe = JSON.parse(readFileSync(new URL("./recipe.json", import.meta.url), "utf8"))
		const entities = process.env.entities === undefined ? recipe.default_subjects : JSON.parse(process.env.entities)
		if (!Array.isArray(entities) || entities.some((name) => typeof name !== "string" || !name.trim()))
			throw new Error(
				"entities must be an array of subjects configured in visual-identity; use [] for no identity",
			)
		if (process.env.count !== undefined)
			throw new Error("count is retired for images: visual-identity returns text, not seed images")
		const args = { prompt }
		for (const key of [
			"model",
			"style",
			"reference_image",
			"filename",
			"alt",
			"negative_prompt",
			"sampler",
			"scheduler",
		])
			if (process.env[key] !== undefined) args[key] = process.env[key]
		for (const key of ["width", "height", "steps", "guidance", "seed", "style_strength", "reid_strength"])
			if (process.env[key] !== undefined) {
				const value = Number(process.env[key])
				if (!process.env[key].trim() || !Number.isFinite(value)) throw new Error(`Invalid ${key}`)
				args[key] = value
			}
		if (process.env.reference_paths !== undefined) args.reference_paths = JSON.parse(process.env.reference_paths)
		if (process.env.transparent_background !== undefined) {
			if (!["true", "false"].includes(process.env.transparent_background))
				throw new Error("transparent_background must be true or false")
			args.transparent_background = process.env.transparent_background === "true"
		}
		const request = { entities: [...new Set(entities)], args }
		writeFileSync("request.json", JSON.stringify(request))
		process.stdout.write(JSON.stringify(request))
		break
	}
	case "compose": {
		const request = JSON.parse(process.env.REQUEST)
		const identities = JSON.parse(process.env.IDENTITIES)
		if (!Array.isArray(identities) || identities.length !== request.entities.length)
			throw new Error("Identity count differs from the frozen image request")
		const args = {
			...request.args,
			identities,
			filename: request.args.filename ?? `generated-${process.env.RUN_ID}.png`,
			alt:
				request.args.alt ??
				`Generated image${identities.length ? " of " + identities.map((value) => value.subject).join(" and ") : ""}`,
		}
		writeFileSync("generation-request.json", JSON.stringify(args))
		process.stdout.write(JSON.stringify(args))
		break
	}
	default:
		throw new Error("Unknown image playbook file operation")
}
