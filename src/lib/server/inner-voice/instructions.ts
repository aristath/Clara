import { installShortcodes } from "../shortcodes/engine.ts"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
export function loadInnerInstructions(): string {
	const override = join(CLARA_DIR, "INNER_THOUGHT.md")
	return readFileSync(existsSync(override) ? override : join(appRoot(), "data", "INNER_THOUGHT.md"), "utf8")
}

/** One-time installation preserves operator edits and deliberate deletions. */
export function installInnerRecipes(): void {
	installShortcodes("inner")
}
