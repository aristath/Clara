/** Controlled local phone transport for current native callers. */
import { createServer, type IncomingHttpHeaders } from "node:http"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { once } from "node:events"
import { join } from "node:path"
import { SHARED_DIR } from "$lib/server/core/paths"

export async function startTestPhoneDisplay(status: Record<string, unknown>) {
	const path = join(SHARED_DIR, "phone-display.json")
	const original = await readFile(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error
		return null
	})
	const requests: { path: string; headers: IncomingHttpHeaders; bytes: Buffer }[] = []
	const server = createServer((request, response) => {
		void (async () => {
			const chunks: Buffer[] = []
			for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
			requests.push({ path: request.url!, headers: request.headers, bytes: Buffer.concat(chunks) })
			response.writeHead(200, { "Content-Type": "application/json" })
			response.end(JSON.stringify(status))
		})().catch(() => response.destroy())
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Controlled phone did not listen")
	await mkdir(SHARED_DIR, { recursive: true })
	const token = "controlled-phone-display-token-at-least-32-characters"
	await writeFile(path, JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token }))
	return {
		requests,
		token,
		async close() {
			server.closeAllConnections()
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
			if (original) await writeFile(path, original)
			else await rm(path)
		},
	}
}
