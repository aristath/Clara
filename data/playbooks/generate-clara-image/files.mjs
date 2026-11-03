import { readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"

const output = (file, value) => {
	writeFileSync(file, JSON.stringify(value))
	process.stdout.write(JSON.stringify(value))
}
const number = (value, field, fallback, min, max, integer = true) => {
	const n = value === undefined ? fallback : Number(value)
	if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isSafeInteger(n)))
		throw new Error(`${field} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`)
	return n
}

switch (process.env.OPERATION) {
	case "prepare": {
		const operation = process.env.operation ?? "generate"
		if (!["generate", "edit"].includes(operation)) throw new Error("Unknown image operation")
		const name = operation === "edit" ? "edit_image" : "generate_image"
		const source = readFileSync(new URL("./recipe.json", import.meta.url), "utf8")
		const recipe = JSON.parse(source)
		const tools = JSON.parse(readFileSync(new URL("./tools.json", import.meta.url), "utf8"))
		const args = {}
		for (const [key, field] of Object.entries(tools[name].function.parameters.properties)) {
			const value = process.env[key]
			if (value === undefined) continue
			if (field.type === "array") args[key] = JSON.parse(value)
			else if (field.type === "boolean") {
				const boolean = { true: true, false: false, yes: true, no: false, 1: true, 0: false }[
					value.trim().toLowerCase()
				]
				if (boolean === undefined) throw new Error(`${key} must be true or false`)
				args[key] = boolean
			} else args[key] = ["number", "integer"].includes(field.type) ? Number(value) : value
		}
		const scene = operation === "edit" ? args.instruction : args.prompt
		if (!scene?.trim()) throw new Error(`${operation === "edit" ? "instruction" : "prompt"} is required`)
		if (operation === "edit" && !args.input_path?.trim()) throw new Error("input_path is required")
		const identities = process.env.identities === undefined ? undefined : JSON.parse(process.env.identities)
		const entities =
			identities === undefined && operation === "generate" ? (args.entities ?? recipe.default_subjects) : []
		if (!Array.isArray(entities) || entities.some((name) => typeof name !== "string" || !name.trim()))
			throw new Error("entities must be an array of visual-identity subjects, or []")
		output("request.json", {
			operation,
			args,
			adapter_catalog: JSON.parse(readFileSync(new URL("./adapters.json", import.meta.url), "utf8")),
			...(process.env.adapter_settings === undefined
				? {}
				: { adapter_settings: JSON.parse(process.env.adapter_settings) }),
			entities: [...new Set(entities)],
			...(identities === undefined ? {} : { identities }),
			recipe,
			recipe_sha256: createHash("sha256").update(source).digest("hex"),
			styles: JSON.parse(readFileSync(new URL("./styles.json", import.meta.url), "utf8")),
		})
		break
	}
	case "compose": {
		const { operation, args, recipe, recipe_sha256, styles, adapter_catalog, adapter_settings } = JSON.parse(
			process.env.REQUEST,
		)
		const identities = JSON.parse(process.env.IDENTITIES)
		if (
			!Array.isArray(identities) ||
			identities.some(
				(value) =>
					typeof value?.subject !== "string" ||
					typeof value.description !== "string" ||
					!value.description.trim(),
			)
		)
			throw new Error("Invalid text identity")
		const edit = operation === "edit"
		const source = JSON.parse(process.env.IMAGE_SOURCE ?? "null")
		const model_id = args.model ?? recipe.default_model
		const defaults = recipe.models[model_id]
		if (!defaults?.filename) throw new Error(`Unknown image model: ${model_id}`)
		const explicit = args.explicit ?? recipe.explicit ?? false
		const selected = args.adapters ?? recipe.default_adapters
		if (!Array.isArray(selected) || selected.some((id) => typeof id !== "string"))
			throw new Error("adapters must be an array of adapter IDs; [] disables all content adapters")
		const resolved =
			adapter_settings ??
			[...new Set(selected)].map((id) => {
				const adapter = adapter_catalog.find((value) => value.id === id)
				if (!adapter) throw new Error(`Unknown Krea adapter: ${id}`)
				return adapter
			})
		if (!Array.isArray(resolved)) throw new Error("Saved adapter settings are unavailable")
		const adapters = resolved
			.map((adapter) => {
				if (
					typeof adapter?.id !== "string" ||
					!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.safetensors$/.test(adapter.filename)
				)
					throw new Error("Invalid Krea adapter settings")
				return { ...adapter, strength: number(adapter.strength, "adapter strength", 1, 0, 2, false) }
			})
			.filter((adapter) => adapter.strength > 0)
		const styleId = args.style ?? recipe.default_style
		const style = styleId && styleId !== "none" ? styles.find((value) => value.id === styleId) : undefined
		if (styleId && styleId !== "none" && !style) throw new Error(`Unknown Krea style: ${styleId}`)
		const style_strength = number(
			args.style_strength,
			"style_strength",
			style?.default_strength ?? recipe.style_strength,
			0,
			2,
			false,
		)
		const reid_strength = edit
			? number(args.reid_strength, "reid_strength", recipe.reid_strength, 0, 2, false)
			: undefined
		let prompt = [...identities.map((value) => value.description), edit ? args.instruction : args.prompt].join(
			"\n\n",
		)
		if (style && style_strength > 0 && !prompt.trimEnd().endsWith(style.trigger)) prompt += `\n\n${style.trigger}`
		let dimensions = defaults
		if (edit) {
			const scale = Math.min(1, 1024 / Math.max(source.width, source.height))
			const round = (value) => Math.max(64, Math.round((value * scale) / 32) * 32)
			dimensions = { width: round(source.width), height: round(source.height) }
		}
		const width = number(args.width, "width", dimensions.width, 64, 4096)
		const height = number(args.height, "height", dimensions.height, 64, 4096)
		if (width % 32 || height % 32) throw new Error("Dimensions must be multiples of 32")
		const styleSnapshot = style ? { ...style, strength: style_strength } : null
		const filename = args.filename?.trim() || (edit ? "edited.png" : `generated-${process.env.RUN_ID}.png`)
		output("generation-request.json", {
			operation,
			prompt,
			model: defaults.filename,
			model_id,
			...(edit ? { input_path: source.path } : {}),
			width,
			height,
			steps: number(args.steps, "steps", defaults.steps, 1, 2147483647),
			guidance: number(args.guidance, "guidance", defaults.guidance, 0, Number.MAX_VALUE, false),
			seed: number(args.seed, "seed", defaults.seed, -1, Number.MAX_SAFE_INTEGER),
			explicit,
			adapters,
			nsfw: args.nsfw ?? source?.nsfw ?? false,
			...(style && style_strength > 0 ? { style: styleSnapshot } : {}),
			...(reid_strength === undefined ? {} : { reid_strength }),
			negative_prompt: args.negative_prompt,
			sampler: args.sampler ?? defaults.sampler,
			scheduler: args.scheduler ?? defaults.scheduler,
			filename,
			alt: args.alt?.trim() || filename,
			parameters: {
				...args,
				adapters,
				explicit,
				identities,
				image_recipe: recipe,
				image_recipe_sha256: recipe_sha256,
				style: styleSnapshot,
				reid:
					reid_strength === undefined
						? null
						: { filename: "krea2_reid_rank32.safetensors", strength: reid_strength },
				sampler: args.sampler ?? defaults.sampler,
				scheduler: args.scheduler ?? defaults.scheduler,
			},
		})
		break
	}
	default:
		throw new Error("Unknown image playbook file operation")
}
