import { request as httpRequest, type IncomingMessage } from "node:http"
import { Readable } from "node:stream"
import type { Asset } from "../../../../apps/clara-ui/src/browser/index.js"
import { domainOwnerAddress } from "../core/domain-client"
import { error } from "../http-kit"

/** Remaining display/audio hosts authorize the file; Go owns byte streaming. */
export async function mediaResponse(
	asset: Pick<Asset, "mimeType" | "filename">,
	source: string | { id: string; scope: Record<string, unknown> },
	request: Request,
	download = false,
): Promise<Response> {
	const response = await new Promise<IncomingMessage>((resolve, reject) => {
		const client = httpRequest(
			{
				...domainOwnerAddress(),
				path: "/_clara/media/file",
				method: "POST",
				agent: false,
				signal: request.signal,
				headers: {
					"Content-Type": "application/json",
					"X-Clara-Proxy-Owner": "1",
					...(request.headers.has("range") ? { Range: request.headers.get("range")! } : {}),
				},
			},
			resolve,
		)
		client.on("error", reject)
		client.end(
			JSON.stringify({
				asset: typeof source === "string" ? asset : { ...asset, id: source.id },
				path: typeof source === "string" ? source : undefined,
				scope: typeof source === "string" ? undefined : source.scope,
				download,
			}),
		)
	})
	if ((response.statusCode ?? 500) >= 400 && response.statusCode !== 416) {
		const chunks: Buffer[] = []
		for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk)
		const reply = JSON.parse(Buffer.concat(chunks).toString()) as { message: string }
		error(response.statusCode!, reply.message)
	}
	const headers = new Headers()
	for (const [name, value] of Object.entries(response.headers))
		if (value !== undefined && name !== "connection" && name !== "transfer-encoding")
			headers.set(name, Array.isArray(value) ? value.join(", ") : value)
	return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
		status: response.statusCode,
		headers,
	})
}
