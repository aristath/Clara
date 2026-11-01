import { installShortcodes } from "./engine.ts"

/** Install once, preserving custom edits, disabling and deliberate deletion. */
export function installFollowUpRecipe(): void {
	installShortcodes("follow-up")
}
