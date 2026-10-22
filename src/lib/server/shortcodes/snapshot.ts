import { innerPlaybookAllowed } from "../inner-voice/playbook-policy"
import { getPlaybook } from "../playbooks/definitions"
import { isInnerProfile } from "@clara/shared"
import { ShortcodeStore } from "./store"
import { validateRecipeTarget, type CapabilityDefinitions } from "./capabilities"
import { shortcodeInstructions } from "./instructions"
import type { RecipeSnapshot } from "./recipes"
import { isShortcodeAllowed } from "@clara/shared"
import type { ToolPermissionScope } from "../tools/permissions"
export function loadShortcodeSnapshot(
	definitions: CapabilityDefinitions,
	store = new ShortcodeStore(),
	scope?: ToolPermissionScope,
) {
	const { items, errors } = store.list(),
		recipes: RecipeSnapshot[] = []
	for (const snapshot of items) {
		if (!snapshot.recipe.enabled) continue
		if (scope && !isShortcodeAllowed(scope.settings, scope.profile, snapshot.recipe.name)) continue
		if (
			scope &&
			!definitions.some(
				(d) =>
					d.type === "function" &&
					d.function.name === (snapshot.recipe.playbook ? "run_playbook" : snapshot.recipe.tool_call),
			)
		)
			continue
		if (scope && isInnerProfile(scope.profile) && snapshot.recipe.playbook) {
			const playbook = getPlaybook(snapshot.recipe.playbook)
			if (!playbook || !innerPlaybookAllowed(playbook, scope)) continue
		}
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
