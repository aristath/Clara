import { request as httpRequest, type IncomingMessage } from "node:http"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { decodeGoReply, GoTransportError } from "../core/go-engine.ts"

import { domainTransport, domainObservations, domainOwnerAddress, type DomainReply } from "../core/domain-client"
import { encodeGoValues, decodeGoValues } from "../core/go-values"

function mediaRequest(input: Record<string, unknown>) {
	const { source, media, conversation } = domainObservations()
	const { pendingReferences, ...request } = input
	return encodeGoValues({
		domain: "media",
		request,
		source,
		media,
		...(input.op === "references" ? { conversation, pendingReferences } : {}),
	})
}
function mediaResult<T>(reply: DomainReply<T>): T {
	decodeGoValues(reply)
	domainObservations(reply)
	if (reply.error !== undefined) {
		try {
			decodeGoReply({ error: reply.error, errno: reply.errno, code: reply.code, published: reply.published })
		} catch (error) {
			throw Object.assign(error as Error, { retryable: reply.retryable })
		}
	}
	return reply.result
}
function query<T>(input: Record<string, unknown>): T {
	for (;;) {
		const reply = domainTransport<DomainReply<T>>(mediaRequest(input))
		const result = mediaResult(reply)
		if (!reply.next) return result
	}
}
export const mediaQuery = Object.assign(query, {
	async: async <T>(input: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
		mediaResult(domainTransport<DomainReply<unknown>>({ ...mediaRequest(input), prepareOnly: true }))
		for (;;) {
			const reply = await domainTransport.async<DomainReply<T>>(mediaRequest(input), signal)
			const result = mediaResult(reply)
			if (!reply.next) return result
		}
	},
})

/** Facts are pure; a replaced worker can safely calculate them again. */
export function mediaFacts(
	data: string,
	mimeType?: string,
): { mimeType: string | null; dimensions: { width: number | null; height: number | null } } {
	const request = { op: "facts", data, mimeType }
	try {
		return mediaQuery(request)
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return mediaQuery(request)
	}
}

/** Open the destination before requesting bytes; only an explicit completion publishes. */
export async function mediaUpload<T>(
	request: Record<string, unknown>,
	source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): Promise<T> {
	// Validate/encode before opening a socket: cyclic metadata must leave no
	// live request or unobserved response rejection behind.
	const header = JSON.stringify(mediaRequest(request)) + "\n"
	const address = domainOwnerAddress()
	address.path = "/_clara/media/upload"
	const transfer = new AbortController()
	let sourceError: Error | undefined
	let failed: Error | undefined
	const client = httpRequest({
		...address,
		method: "POST",
		agent: false,
		signal: transfer.signal,
		headers: { "Content-Type": "application/x-ndjson", "X-Clara-Proxy-Owner": "1" },
	})
	const response = new Promise<IncomingMessage>((resolve, reject) => {
		client.once("response", (incoming) => {
			incoming.on("error", (error) => {
				failed = error
			})
			resolve(incoming)
		})
		client.on("error", (error) => {
			failed = error
			reject(error)
		})
	})
	async function* frames() {
		const iterator = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]()
		let completed = false
		try {
			for (;;) {
				let next: IteratorResult<Uint8Array>
				try {
					next = await iterator.next()
				} catch (error) {
					sourceError = error instanceof Error ? error : new Error(String(error))
					throw error
				}
				if (next.done) {
					completed = true
					break
				}
				if (transfer.signal.aborted) break
				const chunk = next.value
				if (!chunk.byteLength) continue
				const length = Buffer.alloc(4)
				length.writeUInt32BE(chunk.byteLength)
				yield length
				yield chunk
			}
			if (completed && !transfer.signal.aborted) yield Buffer.alloc(4)
		} finally {
			if (!completed) await iterator.return?.()
		}
	}

	client.write(header)
	let terminal: DomainReply<T> | undefined
	const callId = randomUUID()
	domainObservations({ pending: { callId, domain: "media", op: "upload" } })
	try {
		const incoming = await response
		if (incoming.statusCode !== 200)
			throw new GoTransportError(`Media owner unavailable (${incoming.statusCode}); upload was not replayed`)
		incoming.setEncoding("utf8")
		let sending = false
		let pending = ""
		for await (const chunk of incoming) {
			pending += String(chunk)
			let newline: number
			while ((newline = pending.indexOf("\n")) !== -1) {
				const line = pending.slice(0, newline)
				pending = pending.slice(newline + 1)
				const reply = JSON.parse(line) as DomainReply<T> & { ready?: boolean }
				if (reply.ready) {
					if (sending) throw new Error("Repeated media upload admission")
					sending = true
					mediaResult(reply)
					void pipeline(Readable.from(frames()), client, { signal: transfer.signal }).catch((error) => {
						failed = error as Error
					})
				} else {
					terminal = reply
				}
			}
		}
		if (sourceError) throw sourceError
		if (terminal) return mediaResult(terminal)
		throw sourceError ?? failed ?? new GoTransportError("Media upload ended without a confirmed result")
	} catch (error) {
		if (sourceError) throw sourceError
		if (terminal) return mediaResult(terminal)
		if (failed)
			throw Object.assign(new GoTransportError("Media upload disconnected without a confirmed result"), {
				cause: error,
			})
		throw error
	} finally {
		transfer.abort()
		client.destroy()
		domainObservations({ settled: callId })
	}
}
