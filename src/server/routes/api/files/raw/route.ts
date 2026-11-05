import { currentUserId } from "$lib/server/core/users"
import { error, type RequestEvent } from "$lib/server/http-kit"
import { Readable } from "node:stream"
import { openWorkspaceReadStream } from "$lib/server/files/workspace"

export async function GET({ url }: RequestEvent) {
	const expected = url.searchParams.get("expectedUserId")
	if (expected && expected !== currentUserId()) error(409, "Profile changed. Refresh Files before opening this file.")
	try {
		const file = await openWorkspaceReadStream(url.searchParams.get("path") ?? "")
		return new Response(Readable.toWeb(file.stream) as BodyInit, {
			headers: {
				"Content-Type": file.mimeType,
				"Content-Length": String(file.sizeBytes),
				"Content-Disposition": `inline; filename="${file.filename.replace(/[^\x20-\x7E]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.filename).replace(/['()*]/g, (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase())}`,
			},
		})
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
