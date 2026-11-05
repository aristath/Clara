import { Readable } from "node:stream"
import { isTemporalVisualMimeType } from "@clara/shared"
import { openWorkspaceReadStream } from "$lib/server/files/workspace"
import { error, type RequestEvent } from "$lib/server/http-kit"
import { currentUserId, runWithUserContext, sanitizeUserId } from "$lib/server/core/users"
import { isLocalServiceRequest } from "../../../../local-service-request"

/** Stream validated temporal visual media to the local inference server. */
export async function GET({ url, request }: RequestEvent) {
	const owner = url.searchParams.get("user")
	if (owner !== null && (!owner || owner !== sanitizeUserId(owner))) error(400, "Invalid media owner")
	if (owner && owner !== currentUserId()) {
		// Local inference fetches carry no browser session. Paired devices retain their own profile.
		if (!isLocalServiceRequest(request) || request.headers.has("cookie"))
			error(403, "Media belongs to another profile")
	}
	const file = await runWithUserContext(owner ?? currentUserId(), () =>
		openWorkspaceReadStream(url.searchParams.get("path") ?? "", request.signal),
	).catch((err: unknown) => error(400, err instanceof Error ? err.message : String(err)))
	if (!isTemporalVisualMimeType(file.mimeType)) {
		file.stream.destroy()
		error(415, "Only video and GIF attachments are available here")
	}
	return new Response(Readable.toWeb(file.stream) as BodyInit, {
		headers: {
			"Content-Type": file.mimeType,
			"Content-Length": String(file.sizeBytes),
			"Content-Disposition": `inline; filename="${file.filename.replace(/"/g, "")}"`,
			"Cache-Control": "private, max-age=300",
		},
	})
}
