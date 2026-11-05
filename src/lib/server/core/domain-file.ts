import { request } from "node:http"
import { currentUserId } from "./users.ts"
import { domainObservations, domainOwnerAddress } from "./domain-client.ts"

/** Stream bytes from their Go owner; this consumer never opens a local file. */
export function openDomainFile(path: string, signal?: AbortSignal) {
	const params = new URLSearchParams({ path: String(path ?? ""), user: currentUserId() })
	const source = domainObservations().source
	if (source) params.set("source", JSON.stringify(source))
	return new Promise<{
		stream: import("node:http").IncomingMessage
		sizeBytes: number
		mimeType: string
		filename: string
	}>((resolve, reject) => {
		const client = request(
			{
				socketPath: domainOwnerAddress().socketPath,
				path: `/_clara/domains/file?${params}`,
				method: "GET",
				signal,
				headers: { "x-clara-proxy-owner": "1" },
			},
			(stream) => {
				if (stream.statusCode !== 200) {
					const chunks: Buffer[] = []
					stream.on("data", (chunk: Buffer) => chunks.push(chunk))
					stream.on("error", reject)
					stream.on("end", () => {
						try {
							reject(
								new Error(
									(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { message: string }).message,
								),
							)
						} catch {
							reject(new Error(`File owner unavailable (${stream.statusCode})`))
						}
					})
					return
				}
				resolve({
					stream,
					sizeBytes: Number(stream.headers["content-length"]),
					mimeType: String(stream.headers["content-type"]),
					filename: Buffer.from(String(stream.headers["x-clara-filename"]), "base64").toString("utf8"),
				})
			},
		)
		client.on("error", reject)
		client.end()
	})
}
