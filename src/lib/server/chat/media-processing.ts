import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { createInterface } from "node:readline"
import { domainOwnerAddress, domainObservations, type DomainReply } from "../core/domain-client"
import { encodeGoValues } from "../core/go-values"
import { decodeGoReply } from "../core/go-engine"
import runtime from "../core/runtime-config"
import { mediaCatalog, mediaScope } from "./media-catalog"
import { MediaPublishedError } from "./media-records"

/** One private operation keeps codec work independent of catalogue queries. */
export async function processMedia<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted()
	const workspace = join(tmpdir(), "clara-media-" + randomUUID())
	const native = openMediaProcess<T>({
		...mediaScope(),
		...request,
		workspace,
		ffmpeg: runtime.media.ffmpeg,
		ffprobe: runtime.media.ffprobe,
	})
	const abort = () => native.close()
	signal?.addEventListener("abort", abort, { once: true })
	let owned = false
	const callId = randomUUID()
	domainObservations({ pending: { callId, domain: "media", op: String(request.op) } })
	try {
		let result
		for await (const event of native.events) {
			if (event.type === "workspace" && event.data === workspace) owned = true
			if (event.type === "workspace-cleaned" && event.data === workspace) owned = false
			if (event.type === "result") result = event.result
		}
		if (!result)
			throw Object.assign(new Error("Media processing ended without a confirmed result"), {
				outcomeUnknown: true,
			})
		const value = decodeGoReply<T>({ ...result, value: result.result })
		if (request.op !== "image-data-url") mediaCatalog().invalidate()
		return value
	} catch (error) {
		if ((error as { published?: boolean }).published) {
			mediaCatalog().invalidate()
			throw new MediaPublishedError(error)
		}
		if (signal?.aborted)
			throw Object.assign(new Error("The operation was aborted", { cause: error }), {
				name: "AbortError",
				code: "ABORT_ERR",
			})
		throw error
	} finally {
		try {
			signal?.removeEventListener("abort", abort)
			let reported = false
			for (;;) {
				try {
					await native.cleanup()
					break
				} catch (error) {
					if (!reported) {
						console.warn(
							"Interrupted codec cleanup retained; retrying its recorded process identity:",
							error,
						)
						reported = true
					}
					await new Promise((resolve) => setTimeout(resolve, 250))
				}
			}
			if (owned && native.executable)
				await new Promise<void>((resolve) => {
					const cleanup = spawn(native.executable, ["--cleanup-workspace", workspace], {
						stdio: "ignore",
					})
					cleanup.once("error", () => resolve())
					cleanup.once("close", (code) => {
						if (code !== 0) console.warn("Media temporary cleanup needs repair:", workspace)
						resolve()
					})
				})
		} finally {
			domainObservations({ settled: callId })
		}
	}
}

// Uses the existing process events/admission controls over the private owner
// socket. A lost connection cleans up the known child; it never reruns a codec.
function openMediaProcess<T>(request: Record<string, unknown>) {
	const client = httpRequest({
		...domainOwnerAddress(),
		path: "/_clara/media/process",
		method: "POST",
		agent: false,
		headers: { "Content-Type": "application/x-ndjson", "X-Clara-Proxy-Owner": "1" },
	})
	let executable = "",
		pid = 0,
		birth = "",
		complete = false,
		stopping = false
	let force: ReturnType<typeof setTimeout> | undefined
	const response = new Promise<IncomingMessage>((resolve, reject) => {
		client.once("response", (incoming) => {
			incoming.on("error", () => undefined)
			resolve(incoming)
		})
		client.on("error", reject)
	})
	void response.catch(() => undefined)
	const send = (value: unknown) => {
		if (!client.destroyed && !client.writableEnded) client.write(JSON.stringify(value) + "\n")
	}
	const close = () => {
		if (stopping) return
		stopping = true
		send({ type: "cancel" })
		client.end()
		force = setTimeout(() => client.destroy(), 2000)
	}
	async function* events() {
		try {
			const { source, media } = domainObservations()
			send(encodeGoValues({ request, source, media }))
			const incoming = await response
			if (incoming.statusCode !== 200) throw new Error(`Media owner unavailable (${incoming.statusCode})`)
			const lines = createInterface({ input: incoming, crlfDelay: Infinity })
			const disconnected = () => lines.close()
			incoming.once("close", disconnected)
			try {
				for await (const line of lines) {
					const event = JSON.parse(line) as {
						type: string
						data?: string
						pid?: number
						birth?: string
						executable?: string
						result?: DomainReply<T>
						source?: unknown
						media?: unknown
					}
					domainObservations(event)
					if (event.type === "ready") executable = event.executable ?? ""
					else if (event.type === "publication-ready") {
						if (!stopping) send({ type: "admit-publication" })
					} else if (event.type === "started") {
						pid = event.pid ?? 0
						birth = event.birth ?? ""
						if (!stopping) send({ type: "admit" })
					} else {
						if (event.type === "result") {
							complete = true
							if (!client.writableEnded) client.end()
						}
						yield event
					}
				}
			} finally {
				incoming.removeListener("close", disconnected)
				lines.close()
			}
			if (!complete) throw new Error("Media processing ended without a confirmed result")
		} catch (error) {
			throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
				outcomeUnknown: !complete,
			})
		} finally {
			clearTimeout(force)
			client.destroy()
		}
	}
	return {
		events: events(),
		close,
		get executable() {
			return executable
		},
		async cleanup() {
			close()
			clearTimeout(force)
			client.destroy()
			if (!complete && pid && birth && executable)
				await new Promise<void>((resolve, reject) => {
					const cleanup = spawn(executable, ["--cleanup", String(pid), birth], { stdio: "ignore" })
					cleanup.once("error", (error) => reject(Object.assign(error, { outcomeUnknown: true })))
					cleanup.once("close", (status) =>
						status === 0
							? resolve()
							: reject(
									Object.assign(new Error("Interrupted codec cleanup needs repair"), {
										outcomeUnknown: true,
									}),
								),
					)
				})
		},
	}
}
