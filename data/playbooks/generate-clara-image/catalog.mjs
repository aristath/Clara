import { readFileSync } from "node:fs"
const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"))
const recipe = read("recipe.json")
const model = process.env.model ?? recipe.default_model
const pipeline = recipe.models[model]?.pipeline
if (!pipeline) throw new Error(`Unknown image model: ${model}`)
const config = read(recipe.pipelines[pipeline].config)
const list = (name) => {
	const raw = process.env[name]
	if (!raw) return []
	const value = raw.trim().startsWith("[") || raw.trim().startsWith('"') ? JSON.parse(raw) : raw
	return Array.isArray(value) ? value : [value]
}
const tags = list("tags").map((tag) => String(tag).trim().toLowerCase())
const ids = list("ids")
const terms = (process.env.query ?? "").toLowerCase().trim().split(/\s+/).filter(Boolean)
const offset = Number(process.env.offset ?? 0),
	limit = Math.min(100, Number(process.env.limit ?? 20))
if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
	throw new Error("offset must be nonnegative and limit must be a positive integer (up to 100)")
const catalog = [...new Set(config.fields.filter((field) => field.catalog).map((field) => field.catalog))].flatMap(read)
if (new Set(catalog.map((entry) => entry.id)).size !== catalog.length)
	throw new Error("Duplicate catalog IDs; repair the catalog")
const entries = catalog.filter((entry) => {
	if ((entry.pipeline && entry.pipeline !== pipeline) || (entry.models && !entry.models.includes(model))) return false
	if (process.env.kind && entry.kind?.toLowerCase() !== process.env.kind.trim().toLowerCase()) return false
	if (ids.length && !ids.includes(entry.id)) return false
	const available = (entry.tags ?? []).map((tag) => tag.trim().toLowerCase())
	const text = JSON.stringify(entry).toLowerCase()
	return tags.every((tag) => available.includes(tag)) && terms.every((term) => text.includes(term))
})
console.log(
	JSON.stringify({
		model,
		total: entries.length,
		offset,
		next_offset: offset + limit < entries.length ? offset + limit : null,
		entries: entries.slice(offset, offset + limit),
	}),
)
