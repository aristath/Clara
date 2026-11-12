// Development build tooling only. Go supervises the actual application roles.
import { spawn } from "node:child_process"
import { resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const application = spawn(resolve(root, ".bin/core"), ["--run", "--watch"], {
	cwd: root,
	stdio: "inherit",
	detached: true,
})
const assets = spawn("npm", ["run", "ui:assets", "--", "--watch"], { cwd: root, stdio: "inherit" })
let closing = false
function stop(signal = "SIGTERM") {
	if (closing) return
	closing = true
	assets.kill(signal)
	application.kill(signal)
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop(signal))
for (const child of [application, assets]) {
	child.on("error", (error) => {
		console.error(error.message)
		process.exitCode = 1
		stop()
	})
	child.on("exit", (code) => {
		if (!closing) process.exitCode = code ?? 1
		stop()
	})
}
