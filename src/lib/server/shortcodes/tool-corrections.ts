import type OpenAI from "openai"
import type { ToolResult } from "../tools/types"
import type { RecipeSnapshot, ShortcodeProperty, ShortcodeRecipe } from "./recipes"

/** Model-facing names only. These never replace the harness's backend bindings. */
export function inlineActionTools(recipes: readonly RecipeSnapshot[]): OpenAI.Chat.ChatCompletionTool[] {
	return recipes.map(({ recipe }) => ({
		type: "function",
		function: {
			name: recipe.name,
			description: `<${recipe.name}> is an inline element: ${recipe.description} This name only returns instructions; it never performs the action. Emit the element in response text instead.`,
			// Accept mistaken arguments too: the only result is corrective guidance.
			parameters: { type: "object", properties: {}, additionalProperties: true },
		},
	}))
}

export function inlineActionToolCorrection(recipe: ShortcodeRecipe): ToolResult {
	const minimal = recipe.has_content ? `<${recipe.name}>your content</${recipe.name}>` : `<${recipe.name}/>`
	const lines = [
		`The ${recipe.name} action tool does not exist. Nothing was executed. Use the <${recipe.name}> inline element directly in your response text, outside reasoning, quotes and code.`,
		`Minimal: ${minimal}`,
		recipe.has_content
			? "Put the content you want to use between the opening and closing tags."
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
