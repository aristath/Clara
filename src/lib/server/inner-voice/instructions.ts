import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
export function loadInnerInstructions(): string {
	const override = join(CLARA_DIR, "INNER_THOUGHT.md")
	return readFileSync(existsSync(override) ? override : join(appRoot(), "data", "INNER_THOUGHT.md"), "utf8")
}

/** One-time installation marker preserves later operator edits and deliberate deletions. */
export function installInnerRecipes(): void {
	const directory = join(CLARA_DIR, "shortcodes")
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	const marker = join(directory, ".inner-voice-installed")
	if (existsSync(marker)) return
	for (const name of ["inner-thought", "bring-forward", "terminate-session"]) {
		const path = join(directory, `${name}.json`)
		if (!existsSync(path))
			writeFileSync(path, readFileSync(join(appRoot(), "data", "shortcodes", `${name}.json`)), {
				flag: "wx",
				mode: 0o600,
			})
	}
	writeFileSync(marker, "1\n", { mode: 0o600 })
}
