import { request as httpRequest } from "node:http"
import { workerData } from "node:worker_threads"

// One native store's admission order survives the move from pipes to HTTP.
// Replies and callbacks remain concurrent after Core has captured/admitted work.
const { port, executable } = workerData
const { socketPath, path } = JSON.parse(executable)
const waiting = { stores: [], activity: [] }
const busy = { stores: false, activity: false }
function pump(lane) {
	if (busy[lane]) return
	const queue = waiting[lane]
	while (queue[0]?.completed) queue.shift()
	const task = queue.shift()
	if (task) {
		busy[lane] = true
		task.start()
	}
}
port.on("message", (request) => {
	const input = JSON.parse(request.input),
		domain = input.domain
	const lane =
		domain === "activity" && input.request?.command === "emit"
			? "activity"
			: ["agenda", "agenda-tool", "media"].includes(domain)
				? "stores"
				: null
	const ordered = lane !== null
	let client,
		started = false,
		released = false
	const task = { completed: false, start }
	function release() {
		if (!ordered || !started || released) return
		released = true
		busy[lane] = false
		pump(lane)
	}
	function finish(message) {
		if (task.completed) return
		task.completed = true
		release()
		if (request.reply) {
			request.reply.postMessage(message)
			request.reply.close()
		} else {
			port.postMessage(message)
			Atomics.store(request.signal, 0, 1)
			Atomics.notify(request.signal, 0)
		}
	}
	function cancel() {
		if (task.completed) return
		client?.destroy()
		finish({ error: "Operation cancelled", fatal: false })
	}
	request.reply?.on("message", cancel)
	request.reply?.on("close", cancel)
	function start() {
		started = true
		client = httpRequest(
			{
				socketPath,
				path,
				method: "POST",
				agent: false,
				headers: {
					"content-type": "application/json",
					"x-clara-proxy-owner": "1",
					...(ordered ? { "x-clara-agenda-admission": "1" } : {}),
				},
			},
			(response) => {
				release()
				const chunks = []
				response.on("data", (chunk) => chunks.push(chunk))
				response.on("error", (error) => finish({ error: error.message, fatal: false }))
				response.on("end", () => {
					try {
						const output = Buffer.concat(chunks).toString("utf8"),
							reply = JSON.parse(output)
						if (response.statusCode !== 200 || !("value" in reply || "error" in reply))
							throw new Error(`Core owner unavailable (${response.statusCode}); request was not replayed`)
						finish({ output })
					} catch (error) {
						finish({ error: error instanceof Error ? error.message : String(error), fatal: false })
					}
				})
			},
		)
		client.on("error", (error) => finish({ error: error.message, fatal: false }))
		client.end(request.input)
	}
	if (ordered) {
		waiting[lane].push(task)
		pump(lane)
	} else start()
})
