import { createServer } from "node:http"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { ToolResult } from "$lib/server/tools/types"

export function mediaTestApp(root: string) {
	const directory = mkdtempSync(join(tmpdir(), "clara-media-app-"))
	cpSync(join(root, "data"), join(directory, "data"), { recursive: true })
	for (const name of ["scripts", ".bin"]) symlinkSync(join(root, name), join(directory, name))
	return directory
}

/** The external backend keeps accepted work through Go replacement. Only its
 * render completion is controlled; submission, polling and publication are real. */
export async function controlledVideoBackend(
	app: string,
	execute: (id: string, signal: AbortSignal) => Promise<ToolResult>,
	stop?: (id: string) => Promise<void>,
) {
	const directory = mkdtempSync(join(tmpdir(), "clara-video-provider-"))
	const jobs = new Map<string, { receipt: Record<string, unknown>; abort: AbortController }>()
	const errors: unknown[] = []
	const requests: { method: string | undefined; path: string | undefined }[] = []
	const complete = (id: string) => {
		const output = join(directory, id)
		mkdirSync(output)
		writeFileSync(join(output, "video.mp4"), Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex"))
		writeFileSync(
			join(output, "preview.png"),
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
				"base64",
			),
		)
		return {
			id: id,
			status: "succeeded",
			result: {
				video_path: join(output, "video.mp4"),
				thumbnail_path: join(output, "preview.png"),
				width: 1024,
				height: 608,
				fps: 24,
				frames: 97,
				duration_seconds: 4,
				seed: 42,
			},
		}
	}

	const server = createServer((request, response) => {
		void (async () => {
			requests.push({ method: request.method, path: request.url })
			const reply = (status: number, value: unknown) => {
				response.writeHead(status, { "Content-Type": "application/json" })
				response.end(JSON.stringify(value))
			}
			if (request.method === "GET" && request.url === "/health") {
				reply(200, {
					capabilities: { api_version: 3 },
					backend: "CUDA ComfyUI",
					model: "minimax_h3_ref2va_pruned-Q4_K_M.gguf",
					encoder: "qwen3vl_32b_minimax_h3-Q4_K_M.gguf",
				})
				return
			}
			if (request.method === "POST" && request.url === "/jobs") {
				const chunks: Buffer[] = []
				for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
				const input = JSON.parse(Buffer.concat(chunks).toString()) as { id: string }
				if (jobs.has(input.id)) throw new Error("Accepted video was submitted twice")
				const job = {
					receipt: { id: input.id, status: "running" } as Record<string, unknown>,
					abort: new AbortController(),
				}
				jobs.set(input.id, job)
				reply(202, job.receipt)
				void execute(input.id, job.abort.signal)
					.then((result) => {
						if (!result.ok) {
							job.receipt = { id: input.id, status: "failed", error: result.text }
							return
						}
						job.receipt = complete(input.id)
					})
					.catch((error: unknown) => {
						errors.push(error)
						job.receipt = { id: input.id, status: "failed", error: String(error) }
					})
				return
			}
			const match = /^\/jobs\/([a-zA-Z0-9_-]+)(\/cancel)?$/.exec(request.url ?? "")
			const job = match ? jobs.get(match[1]) : undefined
			if (!job) return reply(404, {})
			if (request.method === "GET" && !match![2]) return reply(200, job.receipt)
			if (request.method === "POST" && match![2]) {
				try {
					await stop?.(match![1])
				} catch (error) {
					return reply(503, { error: String(error) })
				}
				job.abort.abort()
				return reply(200, { ok: true })
			}
			throw new Error(`Unexpected controlled video request: ${request.method} ${request.url}`)
		})().catch((error: unknown) => {
			errors.push(error)
			response.writeHead(500)
			response.end(String(error))
		})
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Controlled video backend did not listen")
	const path = join(app, "data/runtime.json")
	const config = JSON.parse(readFileSync(path, "utf8")) as { services: Record<string, unknown> }
	config.services = {
		...config.services,
		videoBaseUrl: `http://127.0.0.1:${address.port}`,
		inferenceGpuReleaseUrl: "",
	}
	writeFileSync(path, JSON.stringify(config))
	return {
		errors,
		requests,
		complete(id: string) {
			const receipt = complete(id)
			jobs.set(id, { receipt, abort: new AbortController() })
			return receipt
		},
		pending(id: string) {
			jobs.set(id, { receipt: { id, status: "running" }, abort: new AbortController() })
		},
		cancelled(id: string) {
			jobs.get(id)!.receipt = { id, status: "cancelled" }
		},
		async close() {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
			rmSync(directory, { recursive: true, force: true })
		},
	}
}
