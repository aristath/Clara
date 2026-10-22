import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"

/** Preserve operator edits and deliberate removal after the first installation. */
export function installSoundRecipe(): void {
	const directory = join(CLARA_DIR, "shortcodes")
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	const marker = join(directory, ".sfx-installed")
	if (existsSync(marker)) return
	const path = join(directory, "sfx.json")
	if (!existsSync(path))
		writeFileSync(path, readFileSync(join(appRoot(), "data", "shortcodes", "sfx.json")), {
			flag: "wx",
			mode: 0o600,
		})
	writeFileSync(marker, "1\n", { flag: "wx", mode: 0o600 })
}
