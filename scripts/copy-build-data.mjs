import { cp, mkdir } from "node:fs/promises"
import { resolve } from "node:path"
const root = resolve(import.meta.dirname, "..")
for (const folder of ["web", "templates"]) {
	const target = resolve(root, "build/apps/clara-ui", folder)
	await mkdir(target, { recursive: true })
	await cp(resolve(root, "apps/clara-ui", folder), target, { recursive: true })
}
await mkdir(resolve(root, "build/data"), { recursive: true })
for (const name of ["CONTEXT.md", "CONTEXT_SUBCONSCIOUS.md", "CONTEXT_SUBCONSCIOUS_AUTONOMY.md", "INNER_THOUGHT.md"])
	await cp(resolve(root, "data", name), resolve(root, "build/data", name))
