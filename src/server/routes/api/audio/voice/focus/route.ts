import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { getChatSession } from "$lib/server/chat/sessions"
import { setVoiceFocus } from "$lib/server/audio/voice-focus"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.clientId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.clientId))
		error(400, "Invalid voice client ID")
	if (body.sessionId !== null && (typeof body.sessionId !== "string" || !getChatSession(body.sessionId)))
		error(404, "Chat not found")
	if (body.claim !== undefined && typeof body.claim !== "boolean") error(400, "claim must be a boolean")
	if (typeof body.sequence !== "number" || !Number.isSafeInteger(body.sequence) || body.sequence < 1)
		error(400, "Invalid voice focus sequence")
	if (body.paused !== undefined && typeof body.paused !== "boolean") error(400, "paused must be a boolean")
	const accepted = setVoiceFocus(body.clientId, body.sessionId, body.claim === true, body.sequence, body.paused)
	if (accepted) await configureVoiceListener()
	return json({ accepted })
}
