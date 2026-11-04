import { spawn } from "node:child_process"
import { workerData } from "node:worker_threads"

const { port, executable } = workerData
const child = spawn(executable, [], { stdio: ["pipe", "pipe", "pipe"] })
const pending = []
let failure
let diagnostic = ""

function finish(message) {
	const request = pending.shift()
	if (!request) return
	if (request.reply) {
		request.reply.postMessage(message)
		request.reply.close()
	} else {
		port.postMessage(message)
		Atomics.store(request.signal, 0, 1)
		Atomics.notify(request.signal, 0)
	}
}

function fail(error) {
	failure = error instanceof Error ? error.message : String(error)
	while (pending.length) finish({ error: failure })
}

// JSON strings may contain U+2028/U+2029. readline treats those as boundaries;
// the protocol delimiter is exclusively LF.
let chunks = []
child.stdout.setEncoding("utf8")
child.stdout.on("data", (data) => {
	let start = 0
	let boundary
	while ((boundary = data.indexOf("\n", start)) !== -1) {
		chunks.push(data.slice(start, boundary))
		finish({ output: chunks.join("") })
		chunks = []
		start = boundary + 1
	}
	if (start < data.length) chunks.push(data.slice(start))
})
child.stderr.on("data", (data) => {
	diagnostic += data.toString()
	process.stderr.write(data)
})
child.on("error", fail)
child.stdin.on("error", fail)
child.on("exit", (code) => fail(diagnostic.trim() || `Go engine exited (${code})`))

port.on("message", (request) => {
	pending.push(request)
	if (failure !== undefined) finish({ error: failure })
	else child.stdin.write(request.input + "\n")
})
port.on("close", () => child.stdin.end())
