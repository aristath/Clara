import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import type { RecipeSnapshot, ShortcodeRecipe } from "./recipes"
import { shortcodeCall, shortcodeMutation } from "./engine.ts"

export const SHORTCODES_DIR = join(CLARA_DIR, "shortcodes")
export class ShortcodeStore {
	constructor(readonly directory = SHORTCODES_DIR) {}
	private call<T>(op: string, args: unknown[] = []): T {
		return shortcodeCall<T>(op, args, { directory: this.directory })
	}
	readRecipe(name: string): RecipeSnapshot {
		return this.call("read", [name])
	}
	list(): { items: RecipeSnapshot[]; errors: string[] } {
		try {
			return this.call("list")
		} catch (error) {
			return {
				items: [],
				errors: [`Cannot read shortcode directory: ${error instanceof Error ? error.message : String(error)}`],
			}
		}
	}
	save(name: string, value: unknown, expected?: string): Promise<RecipeSnapshot> {
		return shortcodeMutation(this.directory, name, value, expected)
	}
	async delete(name: string, expected?: string): Promise<void> {
		await shortcodeMutation(this.directory, name, undefined, expected, true)
	}
	history(name: string): string[] {
		return this.call("history", [name])
	}
	historical(name: string, revision: string): ShortcodeRecipe {
		return this.call("historical", [name, revision])
	}
}
