import { soundRecordingPath } from "$lib/server/integrations/sound-library"
import { mediaResponse } from "$lib/server/chat/media-response"
import { error, type RequestEvent } from "$lib/server/http-kit"

export async function GET({ url, request }: RequestEvent) {
	const id = url.searchParams.get("id")
	if (!id) error(400, "A recording is required")
	return mediaResponse(
		{ filename: id.split("/").at(-1)!, mimeType: "audio/ogg; codecs=opus" },
		await soundRecordingPath(id),
		request,
	)
}
