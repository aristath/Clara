import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"

/** Install once, preserving custom edits, disabling and deliberate deletion afterward. */
export function installFollowUpRecipe(): void {
	const directory = join(CLARA_DIR, "shortcodes")
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	const marker = join(directory, ".follow-up-installed")
	if (existsSync(marker)) return
	const recipe = join(directory, "follow-up.json")
	if (!existsSync(recipe))
		writeFileSync(recipe, readFileSync(join(appRoot(), "data/shortcodes/follow-up.json")), {
			flag: "wx",
			mode: 0o600,
		})
	writeFileSync(marker, "1\n", { flag: "wx", mode: 0o600 })
}
