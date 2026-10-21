import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { writeAtomicFile } from "../files/atomic"
import { BUILTIN_ANIMATIONS, parseAnimation, type Animation } from "./animations"

export class AnimationLibrary {
	constructor(private readonly directory = join(CLARA_DIR, "lighting", "animations")) {}
	list(): (Animation & { source: "builtin" | "saved" })[] {
		const animations = new Map<string, Animation & { source: "builtin" | "saved" }>(
			BUILTIN_ANIMATIONS.map((animation) => [
				animation.name,
				{ ...structuredClone(animation), source: "builtin" },
			]),
		)
		let entries: string[]
		try {
			entries = readdirSync(this.directory)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [...animations.values()]
			throw error
		}
		for (const file of entries.filter((name) => name.endsWith(".json"))) {
			const animation = parseAnimation(JSON.parse(readFileSync(join(this.directory, file), "utf8")))
			animations.set(animation.name, { ...animation, source: "saved" })
		}
		return [...animations.values()]
	}
	get(name: string): Animation {
		const animation = this.list().find((item) => item.name === name)
		if (!animation) throw new Error(`Unknown LED animation: ${name}`)
		return animation
	}
	save(value: unknown): Animation {
		const animation = parseAnimation(value)
		mkdirSync(this.directory, { recursive: true })
		writeAtomicFile(join(this.directory, `${animation.name}.json`), `${JSON.stringify(animation, null, 2)}\n`)
		return animation
	}
}

export const animationLibrary = new AnimationLibrary()
