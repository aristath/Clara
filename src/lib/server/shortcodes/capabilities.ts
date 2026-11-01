import type OpenAI from "openai"
import { targetInvocation, type ShortcodeRecipe } from "./recipes"
import { getPlaybookByName } from "../playbooks/definitions"
import { splitExecutionArguments } from "../tools/execution-policy"
import { shortcodeCall } from "./engine.ts"

export type CapabilityDefinitions = OpenAI.Chat.ChatCompletionTool[]
export function validateRecipeTarget(recipe: ShortcodeRecipe, definitions: CapabilityDefinitions): void {
	// Live availability and shared execution options belong to the application;
	// Go owns target selection and schema compatibility for that snapshot.
	const props = Object.fromEntries(Object.entries(recipe.props).map(([key, property]) => [key, property.default]))
	const target = targetInvocation(recipe, props, "example content")
	const available = definitions.some((d) => d.type === "function" && d.function.name === target.name)
	const playbookExists = !recipe.playbook || (available && !!getPlaybookByName(recipe.playbook))
	const args = available && playbookExists ? splitExecutionArguments(target.args).args : target.args
	shortcodeCall("validate-target", [recipe, definitions, playbookExists, args])
}
