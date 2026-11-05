import { request as httpRequest } from "node:http"
import { workerData } from "node:worker_threads"

// Core's existing sync/async bridge carries data over the user's private socket.
// It starts no domain process and never replays an uncertain request.
const { port, executable } = workerData
const { socketPath, path } = JSON.parse(executable)
port.on("message", (request) => {
	const client = httpRequest(
		{
			socketPath,
			path,
			method: "POST",
			agent: false,
			headers: { "content-type": "application/json", "x-clara-proxy-owner": "1" },
		},
		(response) => {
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
	let completed = false
	function finish(message) {
		if (completed) return
		completed = true
		if (request.reply) {
			request.reply.postMessage(message)
			request.reply.close()
		} else {
			port.postMessage(message)
			Atomics.store(request.signal, 0, 1)
			Atomics.notify(request.signal, 0)
		}
	}
	client.on("error", (error) => finish({ error: error.message, fatal: false }))
	client.end(request.input)
})
