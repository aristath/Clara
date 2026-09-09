import { Readable } from "node:stream"
import { openWorkspaceReadStream } from "$lib/server/files/workspace"
import { error, type RequestEvent } from "$lib/server/http-kit"

/** Stream a validated video attachment to the local inference server. */
export async function GET({ url }: RequestEvent) {
	const file = await openWorkspaceReadStream(url.searchParams.get("path") ?? "").catch((err: unknown) =>
		error(400, err instanceof Error ? err.message : String(err)),
	)
	if (!file.mimeType.startsWith("video/")) error(415, "Only video attachments are available here")
	return new Response(Readable.toWeb(file.stream) as BodyInit, {
		headers: {
			"Content-Type": file.mimeType,
			"Content-Length": String(file.sizeBytes),
			"Content-Disposition": `inline; filename="${file.filename.replace(/"/g, "")}"`,
			"Cache-Control": "private, max-age=300",
		},
	})
}
