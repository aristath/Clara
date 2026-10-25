import { isDeepStrictEqual } from "node:util"
import { normalizeBoolean, normalizeNumber } from "../tools/argument-normalization"

export interface ShortcodeProperty {
	type: "string" | "number" | "integer" | "boolean" | "object" | "array"
	default: unknown
	omit_if_default?: boolean
	valid_options?: unknown[]
	description?: string
}
export interface ShortcodeRecipe {
	name: string
	description: string
	usage?: string
	enabled: boolean
	has_content: boolean
	content_required?: boolean
	show_content: boolean
	hide_content_prop?: string
	continue_on_result: boolean
	props: Record<string, ShortcodeProperty>
	tool_call?: string
	playbook?: string
	tool_call_args: Record<string, unknown>
	examples: string[]
}
export interface RecipeSnapshot {
	recipe: ShortcodeRecipe
	revision: string
}
export const RECIPE_NAME = /^[a-z][a-z0-9_-]*$/
const RESERVED = new Set([
	"think",
	"analysis",
	"tool_call",
	"tool_response",
	"tool_search",
	"tools_list",
	"script",
	"style",
	"pre",
	"code",
])
export function recipeName(name: string): string {
	if (name.length > 64)
		throw new Error("Inline element names must be at most 64 characters to support native correction tools.")
	if (!RECIPE_NAME.test(name) || RESERVED.has(name) || name.startsWith("clara_"))
		throw new Error(
			"Use a lowercase shortcode name starting with a letter; reasoning, code, discovery and protocol names are reserved.",
		)
	return name
}
export function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}
export function propertyAccepts(prop: ShortcodeProperty, value: unknown): boolean {
	if (value === null && prop.default === null && prop.omit_if_default) return true
	const matches =
		prop.type === "array"
			? Array.isArray(value)
			: prop.type === "object"
				? object(value)
				: prop.type === "integer"
					? Number.isSafeInteger(value)
					: typeof value === prop.type && (prop.type !== "number" || Number.isFinite(value))
	return matches && (!prop.valid_options || prop.valid_options.some((option) => isDeepStrictEqual(option, value)))
}
export function validateRecipe(name: string, value: unknown): ShortcodeRecipe {
	recipeName(name)
	if (!object(value)) throw new Error("Recipe must be a JSON object")
	const allowed = new Set([
		"name",
		"description",
		"usage",
		"enabled",
		"has_content",
		"content_required",
		"show_content",
		"hide_content_prop",
		"continue_on_result",
		"props",
		"tool_call",
		"playbook",
		"tool_call_args",
		"examples",
	])
	for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`Unknown recipe field ${key}`)
	if (value.name !== undefined && value.name !== name) throw new Error("Recipe name must match its filename")
	if (typeof value.description !== "string" || !value.description.trim())
		throw new Error("description must explain what the shortcode does")
	if (value.usage !== undefined && (typeof value.usage !== "string" || !value.usage.trim()))
		throw new Error("usage must be nonempty how-to text")
	for (const key of ["enabled", "has_content", "content_required", "show_content", "continue_on_result"])
		if (value[key] !== undefined && typeof value[key] !== "boolean") throw new Error(`${key} must be boolean`)
	if (typeof value.has_content !== "boolean") throw new Error("has_content must be true or false")
	if (value.content_required === true && !value.has_content)
		throw new Error("content_required=true requires has_content=true")
	if ((typeof value.tool_call === "string") === (typeof value.playbook === "string"))
		throw new Error("Specify exactly one tool_call or playbook")
	const target = value.tool_call ?? value.playbook
	if (typeof target !== "string" || !target.trim()) throw new Error("Target must have a name")
	if (!object(value.props ?? {})) throw new Error("props must be an object")
	const props: Record<string, ShortcodeProperty> = {}
	for (const [key, raw] of Object.entries(value.props ?? {})) {
		if (!RECIPE_NAME.test(key) || ["__proto__", "constructor", "prototype"].includes(key))
			throw new Error(`Invalid property name ${key}`)
		if (!object(raw) || !["string", "number", "integer", "boolean", "object", "array"].includes(String(raw.type)))
			throw new Error(`Invalid property type for ${key}`)
		if (
			Object.keys(raw).some(
				(k) => !["type", "default", "omit_if_default", "valid_options", "description"].includes(k),
			)
		)
			throw new Error(`Unknown property field in ${key}`)
		if (raw.omit_if_default !== undefined && typeof raw.omit_if_default !== "boolean")
			throw new Error(`omit_if_default for ${key} must be boolean`)
		if (raw.valid_options !== undefined && (!Array.isArray(raw.valid_options) || !raw.valid_options.length))
			throw new Error(`valid_options for ${key} must be a nonempty array`)
		if (raw.description !== undefined && typeof raw.description !== "string")
			throw new Error(`description for ${key} must be text`)
		const prop = raw as unknown as ShortcodeProperty
		if (!Object.hasOwn(raw, "default") || !propertyAccepts(prop, prop.default))
			throw new Error(`${key} must have a valid default of its declared type and allowed values`)
		if (prop.valid_options?.some((v) => !propertyAccepts({ ...prop, valid_options: undefined }, v)))
			throw new Error(`valid_options for ${key} must match its type`)
		props[key] = structuredClone(prop)
	}
	if (
		value.hide_content_prop !== undefined &&
		(typeof value.hide_content_prop !== "string" || props[value.hide_content_prop]?.type !== "boolean")
	)
		throw new Error("hide_content_prop must name a declared boolean property")
	const args = value.tool_call_args ?? {}
	if (!object(args)) throw new Error("tool_call_args must be an object")
	walk(args, (item) => {
		if (typeof item !== "string" || !item.startsWith("$") || item.startsWith("$$")) return
		if (item === "$content") {
			if (!value.has_content) throw new Error("$content requires has_content=true")
			return
		}
		if (!item.startsWith("$props.") || !Object.hasOwn(props, item.slice(7)))
			throw new Error(
				`Unknown argument reference ${item}; use $content, $props.NAME or $$ for a literal dollar prefix`,
			)
	})
	if (
		value.examples !== undefined &&
		(!Array.isArray(value.examples) || !value.examples.every((e) => typeof e === "string"))
	)
		throw new Error("examples must be an array of strings")
	return {
		name,
		description: value.description,
		...(typeof value.usage === "string" ? { usage: value.usage } : {}),
		enabled: value.enabled !== false,
		has_content: value.has_content,
		...(typeof value.content_required === "boolean" ? { content_required: value.content_required } : {}),
		show_content: value.show_content !== false,
		...(typeof value.hide_content_prop === "string" ? { hide_content_prop: value.hide_content_prop } : {}),
		continue_on_result: value.continue_on_result === true,
		props,
		...(typeof value.tool_call === "string"
			? { tool_call: value.tool_call.trim() }
			: { playbook: String(value.playbook).trim() }),
		tool_call_args: structuredClone(args),
		examples: value.examples ?? [],
	}
}
function walk(value: unknown, visit: (value: unknown) => void) {
	visit(value)
	if (Array.isArray(value)) for (const item of value) walk(item, visit)
	else if (object(value)) for (const item of Object.values(value)) walk(item, visit)
}
export function resolveArguments(
	recipe: ShortcodeRecipe,
	props: Record<string, unknown>,
	content: string,
): Record<string, unknown> {
	const resolve = (value: unknown): unknown => {
		if (typeof value === "string") {
			if (value.startsWith("$$")) return value.slice(1)
			if (value === "$content") return content
			if (value.startsWith("$props.")) return structuredClone(props[value.slice(7)])
		}
		if (Array.isArray(value)) return value.map(resolve)
		if (object(value))
			return Object.fromEntries(
				Object.entries(value)
					.filter(([, item]) => {
						if (typeof item !== "string" || !item.startsWith("$props.")) return true
						const name = item.slice(7),
							prop = recipe.props[name]
						return !prop?.omit_if_default || !isDeepStrictEqual(props[name], prop.default)
					})
					.map(([key, item]) => [key, resolve(item)]),
			)
		return value
	}
	return resolve(recipe.tool_call_args) as Record<string, unknown>
}
export function resolveProperties(
	recipe: ShortcodeRecipe,
	attributes: Record<string, string>,
): { props: Record<string, unknown>; notes: string[] } {
	const props = Object.fromEntries(
		Object.entries(recipe.props).map(([key, prop]) => [key, structuredClone(prop.default)]),
	)
	const notes: string[] = []
	for (const [rawKey, rawValue] of Object.entries(attributes)) {
		const exact = Object.keys(recipe.props).find((key) => key.toLowerCase() === rawKey.toLowerCase())
		const candidates = exact ? [exact] : Object.keys(recipe.props).filter((key) => near(key, rawKey.toLowerCase()))
		if (candidates.length !== 1) {
			notes.push(`Ignored unknown/ambiguous property ${rawKey}; defaults retained`)
			continue
		}
		const key = candidates[0],
			prop = recipe.props[key]
		if (key !== rawKey) notes.push(`Interpreted ${rawKey} as ${key}`)
		if (prop.default === null && prop.omit_if_default && rawValue.trim().toLowerCase() === "null") {
			props[key] = null
			continue
		}
		let value: unknown = rawValue
		if (prop.type === "number" || prop.type === "integer") value = normalizeNumber(value)
		if (prop.type === "boolean") value = normalizeBoolean(value)
		if (prop.type === "object" || prop.type === "array") {
			try {
				value = JSON.parse(rawValue)
			} catch {
				/* fall back to default */
			}
		}
		if (prop.valid_options && typeof value === "string") {
			const matches = prop.valid_options.filter(
				(v) => typeof v === "string" && v.toLowerCase() === (value as string).trim().toLowerCase(),
			)
			if (matches.length === 1) value = matches[0]
		}
		if (propertyAccepts(prop, value)) props[key] = value
		else notes.push(`Used default for invalid ${key}: ${JSON.stringify(prop.default)}`)
	}
	return { props, notes }
}
/** One insertion/deletion/substitution or adjacent transposition; only unique matches are used. */
function near(a: string, b: string): boolean {
	if (Math.abs(a.length - b.length) > 1) return false
	for (let i = 0; i < Math.max(a.length, b.length); i++)
		if (a[i] !== b[i]) {
			return (
				a.slice(i + 1) === b.slice(i + 1) ||
				a.slice(i) === b.slice(i + 1) ||
				a.slice(i + 1) === b.slice(i) ||
				(a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
			)
		}
	return true
}
export function targetInvocation(recipe: ShortcodeRecipe, props: Record<string, unknown>, content: string) {
	const args = resolveArguments(recipe, props, content)
	return recipe.playbook
		? { name: "run_playbook", args: { playbook_id: recipe.playbook, inputs: args } }
		: { name: recipe.tool_call!, args }
}
