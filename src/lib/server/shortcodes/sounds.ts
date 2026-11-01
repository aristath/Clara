import { installShortcodes } from "./engine.ts"

/** Preserve operator edits and deliberate removal after the first installation. */
export function installSoundRecipe(): void {
	installShortcodes(
		"sounds",
		'Temporary breathing loops expire after 30s by default. Use <sfx duration="20s">preset-name</sfx> to override; expiry gently restores default breathing. Speech, one-shots, a replacement loop or stop_sfx ends the temporary state sooner.',
	)
}
