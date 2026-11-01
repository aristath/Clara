import { shortcodeCall } from "./engine.ts"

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
export function recipeName(name: string): string {
	return shortcodeCall("recipe-name", [name])
}
export function propertyAccepts(prop: ShortcodeProperty, value: unknown): boolean {
	return shortcodeCall("property-accepts", [prop, value])
}
export function validateRecipe(name: string, value: unknown): ShortcodeRecipe {
	return shortcodeCall("validate-recipe", [name, value])
}
export function resolveArguments(
	recipe: ShortcodeRecipe,
	props: Record<string, unknown>,
	content: string,
): Record<string, unknown> {
	return shortcodeCall("resolve-arguments", [recipe, props, content])
}
export function resolveProperties(
	recipe: ShortcodeRecipe,
	attributes: Record<string, string>,
): { props: Record<string, unknown>; notes: string[] } {
	return shortcodeCall("resolve-properties", [recipe, attributes])
}
export function targetInvocation(
	recipe: ShortcodeRecipe,
	props: Record<string, unknown>,
	content: string,
): { name: string; args: Record<string, unknown> } {
	return shortcodeCall("target-invocation", [recipe, props, content])
}
