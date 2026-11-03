import { build } from "vite"
import { spawn } from "node:child_process"
import { resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
await build({
	root,
	build: {
		emptyOutDir: false,
		rollupOptions: { input: { "ui-core": resolve(root, "apps/clara-ui/core.ts") } },
	},
})
const core = spawn(process.execPath, [resolve(root, "build/ui-core.js")], { cwd: root, stdio: "inherit" })
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => core.kill(signal))
core.on("exit", (code) => process.exit(code ?? 1))
core.on("error", (error) => {
	console.error(error)
	process.exitCode = 1
})
