import { existsSync, watchFile, unwatchFile } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const development = process.argv.includes("--dev")
const serverEntry = resolve(root, "build", "index.js")
const coreEntry = resolve(root, ".bin", "core")
const children = new Set()
const servers = new Map([
	["execution", { command: coreEntry, args: ["--execution-provider"], child: null, timer: null, replacing: false }],
	["legacy", { command: process.execPath, args: [serverEntry], child: null, timer: null, replacing: false }],
	["core", { command: coreEntry, args: [], child: null, timer: null, replacing: false }],
])
let shuttingDown = false

if (!development && !existsSync(serverEntry)) throw new Error("Build Clara before starting it")
if (development) {
	start("vite", ["build", "--watch"], "server-build")
	start("npm", ["run", "ui:assets", "--", "--watch"], "ui-assets")
	for (const [name, path] of [
		["legacy", serverEntry],
		["core", coreEntry],
	])
		watchFile(path, { interval: 500 }, (current, previous) => {
			if (current.mtimeMs === previous.mtimeMs || current.mtimeMs === 0) return
			const server = servers.get(name)
			clearTimeout(server.timer)
			server.timer = setTimeout(() => restart(name), 100)
		})
}
launch("execution")
launch("core")
if (existsSync(serverEntry)) launch("legacy")
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown(signal))

function launch(name) {
	if (shuttingDown) return
	const server = servers.get(name)
	server.replacing = false
	server.child = start(server.command, server.args, name)
}
function restart(name) {
	const server = servers.get(name)
	if (shuttingDown || server.replacing) return
	clearTimeout(server.timer)
	if (server.child) {
		server.replacing = true
		server.child.kill("SIGTERM")
	} else launch(name)
}
function start(command, args, name) {
	// The launcher forwards terminal signals in owner order; servers must not
	// receive the terminal's process-group signal before legacy has settled.
	const child = spawn(command, args, { cwd: root, stdio: "inherit", env: process.env, detached: servers.has(name) })
	children.add(child)
	child.once("error", (error) => console.error(`${name}: ${error.message}`))
	child.once("close", (code, signal) => {
		children.delete(child)
		const server = servers.get(name)
		if (server?.child === child) server.child = null
		if (shuttingDown) return
		if (server) {
			// Each owner recovers independently; a front-door rebuild must leave
			// accepted native VM, process and model handles alive.
			if (server.replacing) launch(name)
			else {
				console.error(`${name} exited with ${signal ?? code}; restarting`)
				server.timer = setTimeout(() => launch(name), 3000)
			}
		} else {
			console.error(`${name} exited with ${signal ?? code}`)
			process.exitCode = code ?? 1
			shutdown("SIGTERM")
		}
	})
	return child
}
async function shutdown(signal) {
	if (shuttingDown) return
	shuttingDown = true
	for (const server of servers.values()) clearTimeout(server.timer)
	unwatchFile(serverEntry)
	unwatchFile(coreEntry)
	const core = servers.get("core").child
	const legacy = servers.get("legacy").child
	const execution = servers.get("execution").child
	const stopped = (child) =>
		child && child.exitCode === null && child.signalCode === null
			? new Promise((resolve) => child.once("close", resolve))
			: Promise.resolve()
	const drained = stopped(legacy)
	for (const child of children) if (child !== core && child !== execution) child.kill(signal)
	// Settling accepted work still needs the native stores and private callbacks.
	await drained
	const detached = stopped(core)
	core?.kill(signal)
	await detached
	execution?.kill(signal)
}
