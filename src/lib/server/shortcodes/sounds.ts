import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
import { ShortcodeStore } from "./store"

/** Preserve operator edits and deliberate removal after the first installation. */
export function installSoundRecipe(): void {
	const directory = join(CLARA_DIR, "shortcodes")
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	const marker = join(directory, ".sfx-installed")
	const path = join(directory, "sfx.json")
	if (!existsSync(marker) && !existsSync(path))
		writeFileSync(path, readFileSync(join(appRoot(), "data", "shortcodes", "sfx.json")), {
			flag: "wx",
			mode: 0o600,
		})
	if (!existsSync(marker)) writeFileSync(marker, "1\n", { flag: "wx", mode: 0o600 })
	const durationMarker = join(directory, ".sfx-duration-installed")
	if (existsSync(durationMarker)) return
	// Add the duration binding to existing SFX recipes, retaining custom fields and deletion.
	const store = new ShortcodeStore(directory)
	let current: ReturnType<ShortcodeStore["readRecipe"]>
	try {
		current = store.readRecipe("sfx")
	} catch {
		return
	}
	const { recipe, revision } = current
	if (
		recipe.tool_call === "play_sfx" &&
		recipe.tool_call_args.sequence === "$content" &&
		!Object.hasOwn(recipe.props, "duration") &&
		!Object.hasOwn(recipe.tool_call_args, "duration")
	) {
		const bundled = new ShortcodeStore(join(appRoot(), "data", "shortcodes")).readRecipe("sfx").recipe
		store.save(
			"sfx",
			{
				...recipe,
				props: { ...recipe.props, duration: bundled.props.duration },
				tool_call_args: { ...recipe.tool_call_args, duration: "$props.duration" },
				usage: `${recipe.usage ?? recipe.description}\nTemporary breathing loops expire after 30s by default. Use <sfx duration="20s">preset-name</sfx> to override; expiry gently restores default breathing. Speech, one-shots, a replacement loop or stop_sfx ends the temporary state sooner.`,
			},
			revision,
		)
	}
	writeFileSync(durationMarker, "1\n", { flag: "wx", mode: 0o600 })
}
