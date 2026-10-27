import { isDeepStrictEqual } from "node:util"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"
import type { ToolResult } from "../tools/types"
import type { ShortcodeProperty, ShortcodeRecipe } from "./recipes"

/** Resolve a mistaken tag/fragment, never a prefix of a different native name. */
export function inlineActionToolName(name: string): string | undefined {
	return /^<?([a-z][a-z0-9_-]{0,63})(?=$|[\s/>])/.exec(name.trim())?.[1]
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/** Parse for an instructional example only. No dispatcher or execution is involved. */
function suppliedExample(recipe: ShortcodeRecipe, name: string): string | undefined {
	if (name === recipe.name) return undefined
	let text = name.trim()
	if (!text.startsWith("<")) text = "<" + text
	if (!text.endsWith(">")) text += ">"
	const invocations: ShortcodeInvocation[] = []
	let outside = ""
	const parser = new ShortcodeParser(
		[{ recipe, revision: "correction" }],
		(part) => {
			outside += part
		},
		(value) => {
			invocations.push(value)
		},
	)
	parser.push(text)
	parser.finish()
	const invocation = invocations[0]
	if (invocations.length !== 1 || outside.trim() || invocation.error) return undefined
	const attributes = Object.entries(invocation.props)
		.flatMap(([key, value]) => {
			const property = recipe.props[key]
			if (isDeepStrictEqual(value, property.default)) return []
			const structured = property.type === "object" || property.type === "array"
			const quote = structured ? "'" : '"'
			const raw = structured ? JSON.stringify(value) : String(value)
			const encoded = escape(raw).replaceAll(quote, structured ? "&apos;" : "&quot;")
			return [` ${key}=${quote}${encoded}${quote}`]
		})
		.join("")
	const opening = `<${recipe.name}${attributes}`
	return invocation.content ? `${opening}>${escape(invocation.content)}</${recipe.name}>` : `${opening}/>`
}

export function inlineActionToolCorrection(recipe: ShortcodeRecipe, suppliedName = recipe.name): ToolResult {
	const example = suppliedExample(recipe, suppliedName)
	if (example)
		return {
			ok: false,
			text: `Nothing was executed. The <${recipe.name}> inline element is available. Write it directly in your response text, outside reasoning, quotes and code.\nWrite: ${example}`,
			data: { inline_element: recipe.name, executed: false },
		}
	const minimal =
		(recipe.content_required ?? recipe.has_content)
			? `<${recipe.name}>your content</${recipe.name}>`
			: `<${recipe.name}/>`
	const lines = [
		`Nothing was executed. The <${recipe.name}> inline element is available. Write it directly in your response text, outside reasoning, quotes and code.`,
		`Minimal: ${minimal}`,
		recipe.has_content
			? recipe.content_required === false
				? "The body is optional."
				: "Put the content you want to use between the opening and closing tags."
			: "This element has no body.",
		"All properties are optional and have defaults. Put properties inside the opening tag as attributes.",
		"Use double quotes for scalar values and single quotes around JSON for object or array values.",
	]
	for (const [name, property] of Object.entries(recipe.props)) {
		lines.push(
			`${name}: ${property.type}; default=${JSON.stringify(property.default)}${property.omit_if_default ? "; omit to inherit the target default" : ""}${property.valid_options ? `; allowed=${JSON.stringify(property.valid_options)}` : ""}${property.description ? `; ${property.description}` : ""}`,
		)
		if (property.default !== null) lines.push(`Attribute syntax: ${attribute(name, property)}`)
	}
	if (recipe.usage) lines.push(recipe.usage)
	lines.push("Write the element to request the action; this correction is not a completion receipt.")
	return { ok: false, text: lines.join("\n"), data: { inline_element: recipe.name, executed: false } }
}

function attribute(name: string, property: ShortcodeProperty): string {
	const json = property.type === "object" || property.type === "array"
	const value = json ? JSON.stringify(property.default) : String(property.default)
	const escaped = value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', json ? '"' : "&quot;")
		.replaceAll("'", "&apos;")
	return `${name}=${json ? "'" : '"'}${escaped}${json ? "'" : '"'}`
}
