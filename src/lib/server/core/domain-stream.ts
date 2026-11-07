import { request, type IncomingMessage } from "node:http"
import { createInterface } from "node:readline"
import { domainOwnerAddress } from "./domain-client.ts"
import { GoTransportError } from "./go-engine.ts"

/** Data streams from the same native owner socket as domain requests. */
export function openDomainStream(path: string, fields: Record<string, string>, signal?: AbortSignal) {
	const params = new URLSearchParams(fields)
	return new Promise<IncomingMessage>((resolve, reject) => {
		const client = request(
			{
				socketPath: domainOwnerAddress().socketPath,
				path: `${path}?${params}`,
				method: "GET",
				signal,
				headers: { "x-clara-proxy-owner": "1" },
			},
			(stream) => {
				if (stream.statusCode !== 200) {
					stream.resume()
					reject(
						Object.assign(new GoTransportError(`Native stream unavailable (${stream.statusCode})`), {
							status: stream.statusCode,
						}),
					)
					return
				}
				resolve(stream)
			},
		)
		client.on("error", reject)
		client.end()
	})
}

export async function* domainStreamValues<T>(path: string, fields: Record<string, string>, signal?: AbortSignal) {
	const incoming = await openDomainStream(path, fields, signal)
	const lines = createInterface({ input: incoming, crlfDelay: Infinity })
	const cancel = () => {
		lines.close()
		incoming.destroy()
	}
	signal?.addEventListener("abort", cancel, { once: true })
	if (signal?.aborted) cancel()
	try {
		for await (const line of lines) if (line.trim()) yield JSON.parse(line) as T
	} finally {
		signal?.removeEventListener("abort", cancel)
		lines.close()
		incoming.destroy()
	}
}
