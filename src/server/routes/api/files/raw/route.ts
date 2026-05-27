import { error, type RequestEvent } from "$lib/server/http-kit"
import { Readable } from "node:stream"
import { openWorkspaceReadStream } from "$lib/server/files/workspace"

export async function GET({ locals, url }: RequestEvent) {
	try {
		const file = await openWorkspaceReadStream(url.searchParams.get("path") ?? "", locals.userId)
		return new Response(Readable.toWeb(file.stream) as BodyInit, {
			headers: {
				"Content-Type": file.mimeType,
				"Content-Length": String(file.sizeBytes),
				"Content-Disposition": `inline; filename="${file.filename.replace(/"/g, "")}"`,
			},
		})
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
