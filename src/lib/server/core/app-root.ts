import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

let cachedAppRoot: string | null = null

export function appRoot(): string {
	const override = process.env.ASSISTANT_APP_ROOT?.trim()
	if (override) return resolve(override)
	cachedAppRoot ??= findAppRoot(MODULE_DIR) ?? findAppRoot(process.cwd()) ?? process.cwd()
	return cachedAppRoot
}

export function findAppRoot(start: string): string | null {
	let dir = resolve(start)
	while (true) {
		if (existsSync(join(dir, "package.json")) && existsSync(join(dir, "scripts"))) return dir
		const parent = dirname(dir)
		if (parent === dir) return null
		dir = parent
	}
}
