import { existsSync } from "node:fs"
import { cp, mkdir, rm } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const source = resolve(root, "apps", "clara-web", "dist")
const target = resolve(root, "build", "apps", "clara-web", "dist")

if (!existsSync(source)) {
	throw new Error(`React app build output not found: ${source}`)
}

await rm(target, { recursive: true, force: true })
await mkdir(dirname(target), { recursive: true })
await cp(source, target, { recursive: true })

// The context template is also shipped when build/ is packaged independently.
await mkdir(resolve(root, "build", "data"), { recursive: true })
for (const name of ["CONTEXT.md", "CONTEXT_SUBCONSCIOUS.md", "CONTEXT_SUBCONSCIOUS_AUTONOMY.md"])
	await cp(resolve(root, "data", name), resolve(root, "build", "data", name))
await cp(resolve(root, "data", "INNER_THOUGHT.md"), resolve(root, "build", "data", "INNER_THOUGHT.md"))

await cp(resolve(root, "data", "shortcodes"), resolve(root, "build", "data", "shortcodes"), { recursive: true })
