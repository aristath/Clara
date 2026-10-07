import { json, type RequestEvent } from "$lib/server/http-kit"
import { voiceListenerStatus, configureVoiceListener } from "$lib/server/audio/voice-listener"
import { currentUserId } from "$lib/server/core/users"
import { focusedVoiceChat, setVoiceFocus } from "$lib/server/audio/voice-focus"
import { updateChatSession, chatSessionIsLocked } from "$lib/server/chat/sessions"

export function GET({ url }: RequestEvent) {
	return json(
		voiceListenerStatus(
			url.searchParams.get("sessionId") ?? undefined,
			url.searchParams.get("clientId") ?? undefined,
		),
	)
}

export async function DELETE() {
	const selected = focusedVoiceChat()
	if (selected?.userId === currentUserId()) {
		if (!chatSessionIsLocked(selected.sessionId))
			updateChatSession(selected.sessionId, { listening_mode: "disabled" })
		setVoiceFocus(selected.clientId, null)
		await configureVoiceListener()
	}
	return json({ ok: true })
}
