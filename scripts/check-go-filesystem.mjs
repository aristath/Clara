import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const nativeFilesystem =
	/\b(?:os\.(?:Open|OpenFile|ReadFile|WriteFile|Stat|Lstat|ReadDir|Mkdir|MkdirAll|MkdirTemp|CreateTemp|Rename|Link|Symlink|Readlink|Remove|RemoveAll|Chmod)|syscall\.(?:Open|Unlink)|filepath\.(?:EvalSymlinks|Walk|WalkDir|Glob))\b/

export function checkGoFilesystem(directory = join(root, "packages")) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name)
		if (entry.isDirectory()) {
			if (path !== join(root, "packages", "storage")) checkGoFilesystem(path)
		} else if (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go")) {
			const match = readFileSync(path, "utf8").match(nativeFilesystem)
			if (match)
				throw new Error(`${relative(root, path)} uses ${match[0]} directly; use the shared storage package.`)
		}
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) checkGoFilesystem()
