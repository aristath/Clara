import { writeAtomicFile } from "../files/atomic"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, lstatSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { recipeName, validateRecipe, type RecipeSnapshot, type ShortcodeRecipe } from "./recipes"

export const SHORTCODES_DIR = join(CLARA_DIR, "shortcodes")
export class ShortcodeStore {
	constructor(readonly directory = SHORTCODES_DIR) {}
	private path(name: string) {
		return join(this.directory, `${recipeName(name)}.json`)
	}
	private read(path: string): string {
		if (!lstatSync(path).isFile()) throw new Error("Recipe must be a regular JSON file")
		return readFileSync(path, "utf8")
	}
	readRecipe(name: string): RecipeSnapshot {
		const text = this.read(this.path(name))
		return { recipe: validateRecipe(name, JSON.parse(text)), revision: this.hash(text) }
	}
	private hash(text: string) {
		return createHash("sha256").update(text).digest("hex")
	}
	list(): { items: RecipeSnapshot[]; errors: string[] } {
		if (!existsSync(this.directory)) return { items: [], errors: [] }
		const items: RecipeSnapshot[] = [],
			errors: string[] = []
		let names: string[]
		try {
			names = readdirSync(this.directory).sort()
		} catch (error) {
			return {
				items,
				errors: [`Cannot read shortcode directory: ${error instanceof Error ? error.message : String(error)}`],
			}
		}
		for (const file of names) {
			if (!file.endsWith(".json")) continue
			try {
				items.push(this.readRecipe(file.slice(0, -5)))
			} catch (error) {
				errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		return { items, errors }
	}

	private archive(name: string): void {
		const path = this.path(name)
		if (!existsSync(path)) return
		const text = this.read(path),
			history = join(this.directory, ".history", name)
		mkdirSync(history, { recursive: true, mode: 0o700 })
		writeAtomicFile(join(history, `${this.hash(text)}.json`), text)
	}
	private checkRevision(name: string, expected?: string) {
		if (
			expected !== undefined &&
			(existsSync(this.path(name)) ? this.hash(this.read(this.path(name))) : "missing") !== expected
		)
			throw new Error("Recipe changed; read it again before editing")
	}
	save(name: string, value: unknown, expected?: string): RecipeSnapshot {
		const recipe = validateRecipe(name, value)
		mkdirSync(this.directory, { recursive: true, mode: 0o700 })
		this.checkRevision(name, expected)
		this.archive(name)
		writeAtomicFile(this.path(name), `${JSON.stringify(recipe, null, 2)}\n`)
		return this.readRecipe(name)
	}
	delete(name: string, expected?: string) {
		this.checkRevision(name, expected)
		this.archive(name)
		if (existsSync(this.path(name))) unlinkSync(this.path(name))
	}
	history(name: string): string[] {
		recipeName(name)
		const path = join(this.directory, ".history", name)
		return existsSync(path)
			? readdirSync(path)
					.filter((f) => /^[a-f0-9]{64}\.json$/.test(f))
					.map((f) => f.slice(0, -5))
			: []
	}
	historical(name: string, revision: string): ShortcodeRecipe {
		recipeName(name)
		if (!/^[a-f0-9]{64}$/.test(revision)) throw new Error("Invalid recipe revision")
		return validateRecipe(name, JSON.parse(this.read(join(this.directory, ".history", name, `${revision}.json`))))
	}
}
