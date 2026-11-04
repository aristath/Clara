import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { createHash } from "node:crypto"
import { resolve, basename } from "node:path"
import { spawnSync } from "node:child_process"

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8")
const output = (value) => process.stdout.write(JSON.stringify(value))
function restore(folder, sources) {
	mkdirSync(folder, { recursive: true })
	for (const [file, source] of Object.entries(sources)) {
		if (basename(file) !== file || file === "." || file === "..")
			throw new Error("Invalid frozen pipeline filename")
		writeFileSync(resolve(folder, file), source)
	}
}

if (process.env.OPERATION === "prepare") {
	const saved = process.env.image_generation ? JSON.parse(process.env.image_generation) : null
	const recipe = saved?.recipe ?? JSON.parse(read("recipe.json"))
	const operation = process.env.operation ?? "generate"
	const tools = JSON.parse(saved?.pipeline.sources["tools.json"] ?? read("tools.json"))
	const model = process.env.model ?? recipe.default_model
	const definition = recipe.models[model]
	if (!definition) throw new Error(`Unknown image model: ${model}`)
	const id = definition.pipeline
	const pipeline = saved?.pipeline ?? { id, ...recipe.pipelines[id] }
	if (!pipeline?.prepare || !pipeline?.render) throw new Error(`Image model ${model} has no pipeline scripts`)
	if (!pipeline.sources) {
		pipeline.sources = Object.fromEntries(
			[...new Set(["recipe.json", "tools.json", ...pipeline.files])].map((file) => {
				if (basename(file) !== file) throw new Error("Pipeline files must be in the playbook folder")
				return [
					file,
					file === "recipe.json"
						? JSON.stringify(recipe)
						: file === "tools.json"
							? JSON.stringify(tools)
							: read(file),
				]
			}),
		)
	}
	const config = JSON.parse(pipeline.sources[pipeline.config])
	if (!config.operations.includes(operation)) throw new Error(`This pipeline does not support ${operation}`)
	const schema = {
		...tools[operation === "edit" ? "edit_image" : "generate_image"].function.parameters.properties,
		...config.properties?.[operation],
	}
	const args = {}
	for (const [key, field] of Object.entries(schema)) {
		const value = process.env[key]
		if (value === undefined) continue
		if (["array", "object"].includes(field.type)) args[key] = JSON.parse(value)
		else if (field.type === "boolean") {
			const parsed = { true: true, false: false, yes: true, no: false, 1: true, 0: false }[
				value.trim().toLowerCase()
			]
			if (parsed === undefined) throw new Error(`${key} must be true or false`)
			args[key] = parsed
		} else args[key] = ["number", "integer"].includes(field.type) ? Number(value) : value
	}
	const required = tools[operation === "edit" ? "edit_image" : "generate_image"].function.parameters.required ?? []
	for (const field of required)
		if (args[field] === undefined || (typeof args[field] === "string" && !args[field].trim()))
			throw new Error(`${field} is required`)
	const identities = process.env.identities === undefined ? undefined : JSON.parse(process.env.identities)
	const entities =
		identities === undefined && operation === "generate" ? (args.entities ?? recipe.default_subjects) : []
	if (!Array.isArray(entities) || entities.some((name) => typeof name !== "string" || !name.trim()))
		throw new Error("entities must be an array of visual-identity subjects, or []")
	if (!saved && pipeline.snapshot) {
		if (!pipeline.sources[pipeline.snapshot]) throw new Error("Missing pipeline snapshot script")
		const file = resolve("snapshot-input.json")
		writeFileSync(file, JSON.stringify({ operation, args, recipe, pipeline }))
		const folder = resolve("snapshot")
		restore(folder, pipeline.sources)
		const entry = resolve(folder, pipeline.snapshot)
		const interpreter = pipeline.snapshot.endsWith(".py")
			? "python3"
			: pipeline.snapshot.endsWith(".sh")
				? "sh"
				: process.execPath
		const result = spawnSync(interpreter, [entry], {
			env: { ...process.env, OPERATION: "snapshot", REQUEST_FILE: file },
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
		})
		if (result.status !== 0) throw new Error(result.stderr || "Pipeline snapshot failed")
		pipeline.sources = JSON.parse(result.stdout)
		rmSync(file)
		rmSync(folder, { recursive: true, force: true })
	}
	const { pipeline: _pipeline, recipe: _recipe, ...previous } = saved ?? {}
	output({
		operation,
		args,
		recipe,
		pipeline,
		saved: saved ? previous : null,
		entities: [...new Set(entities)],
		identities,
		recipe_sha256: createHash("sha256").update(JSON.stringify(recipe)).digest("hex"),
	})
} else if (process.env.OPERATION === "compose") {
	const request = JSON.parse(process.env.REQUEST)
	const { pipeline } = request
	const folder = resolve("pipeline")
	restore(folder, pipeline.sources)
	const entry = resolve(folder, pipeline.prepare)
	if (!Object.hasOwn(pipeline.sources, pipeline.prepare)) throw new Error("Missing pipeline preparation script")
	const interpreter = entry.endsWith(".py") ? "python3" : entry.endsWith(".sh") ? "sh" : process.execPath
	const result = spawnSync(interpreter, [entry], { env: process.env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
	if (result.status !== 0) throw new Error(result.stderr || result.error?.message || "Image preparation failed")
	const settings = JSON.parse(result.stdout)
	const { parameters, ...inputs } = settings
	if (request.args.nsfw !== undefined) inputs.nsfw = request.args.nsfw
	const source = JSON.parse(process.env.IMAGE_SOURCE ?? "null")
	const source_sha256 = request.saved?.source_sha256 ?? source?.sha256
	const effectiveParameters = { ...parameters, nsfw: inputs.nsfw }
	const generation = {
		pipeline,
		recipe: request.recipe,
		settings: inputs,
		parameters: effectiveParameters,
		source_sha256,
	}
	output({
		...inputs,
		source_sha256,
		pipeline,
		settings: inputs,
		parameters: { ...inputs, ...effectiveParameters, image_generation: generation },
	})
} else throw new Error("Unknown image playbook operation")
