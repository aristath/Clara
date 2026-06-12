import { existsSync, watchFile, unwatchFile } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const serverEntry = resolve(root, "build", "index.js")
const children = new Set()

let backend = null
let restartTimer = null
let shuttingDown = false

// Fire-and-forget: both children are tracked in the `children` set for shutdown.
start("vite", ["build", "--watch"], "server-build")
start("npm", ["run", "web:dev"], "web")

if (existsSync(serverEntry)) restartBackend()

watchFile(serverEntry, { interval: 500 }, (current, previous) => {
	if (current.mtimeMs === previous.mtimeMs || current.mtimeMs === 0) return
	clearTimeout(restartTimer)
	restartTimer = setTimeout(restartBackend, 100)
})

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => shutdown(signal))
}

function restartBackend() {
	if (shuttingDown || !existsSync(serverEntry)) return
	if (backend) {
		backend.once("exit", () => {
			if (!shuttingDown) backend = start("node", [serverEntry], "server")
		})
		backend.kill()
		return
	}
	backend = start("node", [serverEntry], "server")
}

function start(command, args, name) {
	const child = spawn(command, args, {
		cwd: root,
		stdio: "inherit",
		env: process.env,
	})
	children.add(child)
	child.once("exit", (code, signal) => {
		children.delete(child)
		if (child === backend) backend = null
		if (!shuttingDown && name !== "server" && code !== 0) {
			console.error(`${name} exited with ${signal ?? code}`)
			shutdown("SIGTERM")
		}
	})
	return child
}

function shutdown(signal) {
	if (shuttingDown) return
	shuttingDown = true
	clearTimeout(restartTimer)
	unwatchFile(serverEntry)
	for (const child of children) child.kill(signal)
}
