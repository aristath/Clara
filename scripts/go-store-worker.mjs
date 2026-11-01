import { spawn } from "node:child_process"
import { workerData } from "node:worker_threads"

const { port, executable } = workerData
const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] })
const pending = new Map()
const maxDiagnosticChars = 1024 * 1024
let sequence = 0
let failure
let diagnostic = ""
let chunks = []

function finish(id, message) {
	const request = pending.get(id)
	if (!request) throw new Error("Unexpected Go store response")
	pending.delete(id)
	if (request.reply) {
		request.reply.postMessage(message)
		request.reply.close()
	} else {
		port.postMessage(message)
		Atomics.store(request.signal, 0, 1)
		Atomics.notify(request.signal, 0)
	}
}
function fail(error, fatal = false) {
	if (failure !== undefined) return
	failure = { error: error instanceof Error ? error.message : String(error), fatal }
	for (const id of pending.keys()) finish(id, failure)
}
child.stdout.setEncoding("utf8").on("data", (chunk) => {
	let start = 0
	let boundary
	while ((boundary = chunk.indexOf("\n", start)) !== -1) {
		chunks.push(chunk.slice(start, boundary))
		const line = chunks.join("")
		chunks = []
		start = boundary + 1
		try {
			const response = JSON.parse(line)
			finish(response.id, { output: JSON.stringify(response.reply) })
		} catch (error) {
			fail(error, true)
		}
	}
	if (start < chunk.length) chunks.push(chunk.slice(start))
})

child.stderr.on("data", (data) => {
	diagnostic = (diagnostic + data.toString()).slice(-maxDiagnosticChars)
	process.stderr.write(data)
})
child.on("error", (error) => fail(error, true))
child.stdin.on("error", fail)
child.on("exit", (code, signal) =>
	fail(
		diagnostic.trim() || `Go store exited (${code})`,
		code !== null || ["SIGSEGV", "SIGILL", "SIGBUS", "SIGABRT"].includes(signal),
	),
)
port.on("message", (request) => {
	const id = ++sequence
	pending.set(id, request)
	if (failure !== undefined) finish(id, failure)
	else child.stdin.write(JSON.stringify({ id, request: JSON.parse(request.input) }) + "\n")
})
port.on("close", () => child.kill())
process.on("exit", () => child.kill())
