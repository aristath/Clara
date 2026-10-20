import { ShortcodeStore } from "./store"
import { validateRecipeTarget, type CapabilityDefinitions } from "./capabilities"
import { shortcodeInstructions } from "./instructions"
import type { RecipeSnapshot } from "./recipes"
export function loadShortcodeSnapshot(definitions: CapabilityDefinitions, store = new ShortcodeStore()) {
	const { items, errors } = store.list(),
		recipes: RecipeSnapshot[] = []
	for (const snapshot of items) {
		if (!snapshot.recipe.enabled) continue
		try {
			validateRecipeTarget(snapshot.recipe, definitions)
			recipes.push(snapshot)
		} catch (error) {
			errors.push(`${snapshot.recipe.name}: ${error instanceof Error ? error.message : String(error)}`)
		}
	}
	return {
		recipes,
		instructions: shortcodeInstructions(recipes),
		errors,
		managementAvailable: definitions.some((d) => d.type === "function" && d.function.name === "shortcode_recipes"),
	}
}
