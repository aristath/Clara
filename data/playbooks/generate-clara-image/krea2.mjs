import { readFileSync } from "node:fs"
const output = (value) => process.stdout.write(JSON.stringify(value))
const number = (value, field, fallback, min, max, integer = true) => {
	const raw = value === undefined ? fallback : value
	const n = typeof raw === "string" && raw.trim() ? Number(raw) : raw
	if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isSafeInteger(n)))
		throw new Error(`${field} must be ${integer ? "an integer" : "a number"} from ${min} to ${max}`)
	return n
}

{
	const { operation, args, recipe, recipe_sha256, pipeline, saved } = JSON.parse(
		process.env.OPERATION === "snapshot" ? readFileSync(process.env.REQUEST_FILE, "utf8") : process.env.REQUEST,
	)
	const config = JSON.parse(pipeline.sources["krea2.json"])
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

	const model_id = args.model ?? recipe.default_model
	const manual = args.adapters ?? (args.presets === undefined ? recipe.models[model_id].adapters : undefined)
	const requested =
		manual === undefined ? (args.presets ?? recipe.models[model_id].presets ?? config.defaults.presets ?? []) : []
	const selections = (Array.isArray(requested) ? requested : [requested]).map((value) => {
		const choice = typeof value === "string" ? { id: value } : value
		return choice?.strength === undefined
			? choice
			: { ...choice, strength: number(choice.strength, "preset strength", 1, 0, 2, false) }
	})
	const preset_catalog = JSON.parse(pipeline.sources["presets.json"])
	const presets = selections.map((choice) => {
		const preset = preset_catalog.find((item) => item.id === choice?.id)
		if (!preset) throw new Error(`Unknown image preset: ${choice?.id}`)
		return preset
	})
	const selected =
		manual ??
		presets.flatMap((preset, index) =>
			preset.adapters.map((value) => {
				const choice = typeof value === "string" ? { id: value } : value
				return choice.id === preset.strength_adapter
					? { ...choice, strength: selections[index].strength ?? choice.strength }
					: choice
			}),
		)
	if (!Array.isArray(selected))
		throw new Error("adapters must be an ordered array of {id, strength?}; [] disables optional adapters/styles")
	const resolved = new Map()
	for (const value of selected) {
		const choice = typeof value === "string" ? { id: value } : value
		if (!choice || typeof choice.id !== "string") throw new Error("Each selected adapter needs an id")
		const matches = adapter_catalog.filter((item) => item.id === choice.id)
		if (matches.length > 1) throw new Error(`Duplicate catalog ID: ${choice.id}; repair the catalog`)
		const entry = matches[0]
		if (!entry) throw new Error(`Unknown adapter: ${choice.id}`)
		if ((entry.pipeline && entry.pipeline !== pipeline.id) || (entry.models && !entry.models.includes(model_id)))
			throw new Error(`Adapter ${choice.id} is incompatible with model ${model_id}`)
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.safetensors$/.test(entry.filename))
			throw new Error(`Invalid adapter filename: ${choice.id}`)
		// A later preset replaces both strength and position of a shared adapter.
		resolved.delete(choice.id)
		resolved.set(choice.id, {
			...entry,
			strength: number(choice.strength, "adapter strength", entry.strength, 0, 2, false),
		})
	}
	const adapters = [...resolved.values()]
	if (process.env.OPERATION === "snapshot") {
		const names = new Set([
			`diffusion_models/${recipe.models[model_id].filename}`,
			`text_encoders/${config.encoder}`,
			`vae/${config.vae}`,
			...adapters.map((item) => `loras/${item.filename}`),
			...(operation === "edit" ? [`loras/${config.reid}`] : []),
		])
		config.weights = Object.fromEntries(Object.entries(config.weights).filter(([path]) => names.has(path)))
		output({
			...pipeline.sources,
			"adapters.json": JSON.stringify(adapters),
			"presets.json": JSON.stringify(presets),
			"krea2.json": JSON.stringify(config),
		})
		process.exit(0)
	}
	const enabled = adapters.filter((item) => item.strength > 0)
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
	const defaults = recipe.models[model_id]
	if (!defaults?.filename) throw new Error(`Unknown image model: ${model_id}`)
	const reid_strength = edit
		? number(args.reid_strength, "reid_strength", config.defaults.reid_strength, 0, 2, false)
		: undefined
	let prompt = [...identities.map((value) => value.description), edit ? args.instruction : args.prompt].join("\n\n")
	const keywords = presets.flatMap((preset) =>
		!preset.strength_adapter || enabled.some((item) => item.id === preset.strength_adapter)
			? (preset.keywords ?? [])
			: [],
	)
	for (const trigger of new Set([...enabled.flatMap((item) => item.triggers ?? []), ...keywords])) {
		if (typeof trigger !== "string" || !trigger.trim()) throw new Error("Required triggers must be nonempty text")
		if (!prompt.includes(trigger)) prompt += `\n\n${trigger}`
	}
	let dimensions = defaults
	if (!edit) {
		const orientation = String(args.orientation ?? config.defaults.orientation ?? "")
			.trim()
			.toLowerCase()
		const size = config.orientations?.[orientation] ?? config.orientations?.[config.defaults.orientation]
		dimensions = { ...defaults, ...size }
	}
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
		adapters: enabled,
		...(reid_strength === undefined ? {} : { reid_strength }),
		negative_prompt: args.negative_prompt ?? "",
		sampler: args.sampler ?? defaults.sampler,
		scheduler: args.scheduler ?? defaults.scheduler,
		filename,
		alt: args.alt?.trim() || filename,
		parameters: {
			...args,
			presets: selections,
			model: defaults.filename,
			adapters,
			identities,
			image_recipe: recipe,
			image_recipe_sha256: recipe_sha256,
			styles: enabled.filter((item) => item.kind === "style"),
			reid: reid_strength === undefined ? null : { filename: config.reid, strength: reid_strength },
			sampler: args.sampler ?? defaults.sampler,
			scheduler: args.scheduler ?? defaults.scheduler,
		},
	})
}
