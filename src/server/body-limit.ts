import type { Http2Bindings, HttpBindings } from "@hono/node-server"

export const DEFAULT_BODY_SIZE_LIMIT_BYTES = 50 * 1024 * 1024

const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

export type IncomingBodyStream = AsyncIterable<Buffer | Uint8Array | string> & {
	rawBody?: Buffer
}

type IncomingWithRawBody = (HttpBindings | Http2Bindings)["incoming"] & IncomingBodyStream

export class PayloadTooLargeError extends Error {
	status = 413

	constructor(limit: number) {
		super(`Request body exceeds ${limit} bytes`)
		this.name = "PayloadTooLargeError"
	}
}

export async function enforceRequestBodyLimit(
	request: Request,
	env: HttpBindings | Http2Bindings,
	limit: number,
): Promise<void> {
	if (!BODY_METHODS.has(request.method) || !Number.isFinite(limit)) return

	const contentLength = request.headers.get("content-length")
	if (contentLength) {
		const parsed = Number(contentLength)
		if (Number.isFinite(parsed) && parsed > limit) throw new PayloadTooLargeError(limit)
	}

	await cacheIncomingBodyWithLimit(env.incoming as IncomingWithRawBody, limit)
}

export async function cacheIncomingBodyWithLimit(incoming: IncomingBodyStream, limit: number): Promise<void> {
	if (incoming.rawBody instanceof Buffer) return

	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of incoming) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		size += buffer.byteLength
		if (size > limit) throw new PayloadTooLargeError(limit)
		chunks.push(buffer)
	}
	incoming.rawBody = Buffer.concat(chunks, size)
}

export function payloadTooLargeResponse(): Response {
	return new Response(JSON.stringify({ message: "Payload Too Large" }), {
		status: 413,
		headers: { "Content-Type": "application/json" },
	})
}
