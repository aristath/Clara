import type { ToolResult } from "../tools/types"
import type { ShortcodeRecipe } from "./recipes"

export function inlineActionToolCorrection(recipe: ShortcodeRecipe): ToolResult {
	const minimal = recipe.has_content ? `<${recipe.name}>your content</${recipe.name}>` : `<${recipe.name}/>`
	return {
		ok: false,
		text: `Nothing was executed. Use the <${recipe.name}> inline element directly in your response text, outside reasoning, quotes and code.\nMinimal: ${minimal}\n${recipe.has_content ? "Put the content between the tags." : "This element has no body."} All properties are optional and have defaults.`,
		data: { inline_element: recipe.name, executed: false },
	}
}
