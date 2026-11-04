const output = (value) => process.stdout.write(JSON.stringify(value))
const number = (value, field, fallback, min, max, integer = true) => {
	const raw = value === undefined ? fallback : value
	const n = typeof raw === "string" && raw.trim() ? Number(raw) : raw
	if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isSafeInteger(n)))
		throw new Error(`${field} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`)
	return n
}

{
	const { operation, args, recipe, recipe_sha256, pipeline, saved } = JSON.parse(process.env.REQUEST)
	const config = JSON.parse(pipeline.sources["krea2.json"])
	const styles = JSON.parse(pipeline.sources["styles.json"])
	const adapter_catalog = JSON.parse(pipeline.sources["adapters.json"])
	if (saved) {
		output({
			...saved.settings,
			weights: saved.parameters?.weights ?? saved.settings.weights,
			seed: -1,
			parameters: saved.parameters ?? {},
		})
		process.exit(0)
	}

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
	const explicit = args.explicit ?? config.defaults.explicit ?? false
	const selected = args.adapters ?? config.defaults.adapters
	if (!Array.isArray(selected) || selected.some((id) => typeof id !== "string"))
		throw new Error("adapters must be an array of adapter IDs; [] disables all content adapters")
	const resolved = [...new Set(selected)].map((id) => {
		const adapter = adapter_catalog.find((value) => value.id === id)
		if (!adapter) throw new Error(`Unknown Krea adapter: ${id}`)
		return adapter
	})
	const adapters = resolved
		.map((adapter) => {
			if (typeof adapter?.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.safetensors$/.test(adapter.filename))
				throw new Error("Invalid Krea adapter settings")
			return { ...adapter, strength: number(adapter.strength, "adapter strength", 1, 0, 2, false) }
		})
		.filter((adapter) => adapter.strength > 0)
	const styleId = args.style ?? config.defaults.style
	const style = styleId && styleId !== "none" ? styles.find((value) => value.id === styleId) : undefined
	if (styleId && styleId !== "none" && !style) throw new Error(`Unknown Krea style: ${styleId}`)
	const style_strength = number(
		args.style_strength,
		"style_strength",
		style?.default_strength ?? config.defaults.style_strength,
		0,
		2,
		false,
	)
	const reid_strength = edit
		? number(args.reid_strength, "reid_strength", config.defaults.reid_strength, 0, 2, false)
		: undefined
	let prompt = [...identities.map((value) => value.description), edit ? args.instruction : args.prompt].join("\n\n")
	if (style && style_strength > 0 && !prompt.trimEnd().endsWith(style.trigger)) prompt += `\n\n${style.trigger}`
	let dimensions = defaults
	if (edit) {
		const scale = Math.min(1, config.limits.edit_max_edge / Math.max(source.width, source.height))
		const round = (value) => Math.max(64, Math.round((value * scale) / 32) * 32)
		dimensions = { width: round(source.width), height: round(source.height) }
	}
	const width = number(args.width, "width", dimensions.width, 64, 4096)
	const height = number(args.height, "height", dimensions.height, 64, 4096)
	if (width % 32 || height % 32) throw new Error("Dimensions must be multiples of 32")
	if (
		!config.fields.find((field) => field.key === "sampler").options.includes(args.sampler ?? defaults.sampler) ||
		!config.fields.find((field) => field.key === "scheduler").options.includes(args.scheduler ?? defaults.scheduler)
	)
		throw new Error("Unsupported sampler or scheduler")
	const styleSnapshot = style ? { ...style, strength: style_strength } : null
	const filename = args.filename?.trim() || (edit ? "edited.png" : `generated-${process.env.RUN_ID}.png`)
	output({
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
		negative_prompt: args.negative_prompt ?? "",
		sampler: args.sampler ?? defaults.sampler,
		scheduler: args.scheduler ?? defaults.scheduler,
		filename,
		alt: args.alt?.trim() || filename,
		parameters: {
			...args,
			model: defaults.filename,
			adapters,
			explicit,
			identities,
			image_recipe: recipe,
			image_recipe_sha256: recipe_sha256,
			style: styleSnapshot,
			reid: reid_strength === undefined ? null : { filename: config.reid, strength: reid_strength },
			sampler: args.sampler ?? defaults.sampler,
			scheduler: args.scheduler ?? defaults.scheduler,
		},
	})
}
