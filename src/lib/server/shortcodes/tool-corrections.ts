import type { ToolResult } from "../tools/types"
import type { ShortcodeRecipe } from "./recipes"
import { shortcodeCall } from "./engine.ts"

interface CorrectionPlan {
	example?: string
	minimal: string
	attributes: Record<string, string>
}
export function inlineActionToolName(name: string): string | undefined {
	return shortcodeCall<string | null>("correction-name", [name]) ?? undefined
}

export function inlineActionToolCorrection(recipe: ShortcodeRecipe, suppliedName = recipe.name): ToolResult {
	const { example, minimal, attributes } = shortcodeCall<CorrectionPlan>("correction-plan", [recipe, suppliedName])
	if (example)
		return {
			ok: false,
			text: `Nothing was executed. The <${recipe.name}> inline element is available. Write it directly in your response text, outside reasoning, quotes and code.\nWrite: ${example}`,
			data: { inline_element: recipe.name, executed: false },
		}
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
		if (property.default !== null) lines.push(`Attribute syntax: ${attributes[name]}`)
	}
	if (recipe.usage) lines.push(recipe.usage)
	lines.push("Write the element to request the action; this correction is not a completion receipt.")
	return { ok: false, text: lines.join("\n"), data: { inline_element: recipe.name, executed: false } }
}
