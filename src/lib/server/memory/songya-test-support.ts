import { spawn } from "node:child_process"
import { once } from "node:events"
import { resolve } from "node:path"

/** A real Songya HTTP process against the caller's disposable memory store. */
export async function startSongyaWeb(store: string) {
	const child = spawn(resolve(".bin/songya-web"), ["--store", store, "--listen", "127.0.0.1:0"], {
		stdio: ["ignore", "pipe", "pipe"],
	})
	let output = "",
		errors = ""
	child.stderr.on("data", (chunk) => {
		errors += chunk
	})
	const url = await new Promise<string>((done, reject) => {
		child.stdout.on("data", (chunk) => {
			output += chunk
			const match = /http:\/\/[^\s]+/.exec(output)
			if (match) done(match[0])
		})
		child.on("error", reject)
		child.on("exit", (code) => reject(new Error(`Songya exited ${code}: ${errors}`)))
	})
	return {
		url,
		async close() {
			if (child.exitCode === null) {
				child.kill("SIGTERM")
				await once(child, "exit")
			}
		},
	}
}
