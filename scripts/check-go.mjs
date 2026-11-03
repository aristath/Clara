import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

import { checkGoFilesystem } from "./check-go-filesystem.mjs"

checkGoFilesystem()

const root = fileURLToPath(new URL("../", import.meta.url))
const modules = [
	"tools",
	"apps/clara-ui",
	...readdirSync(join(root, "packages"))
		.sort()
		.map((name) => join("packages", name)),
]

for (const directory of modules) {
	const cwd = join(root, directory)
	if (!existsSync(join(cwd, "go.mod"))) continue
	console.log(`Checking Go module: ${directory}`)
	for (const args of [
		["test", "-race", "./..."],
		["vet", "./..."],
	]) {
		const result = spawnSync("go", args, { cwd, stdio: "inherit" })
		if (result.error) throw result.error
		if (result.status !== 0) process.exit(result.status ?? 1)
	}
}
