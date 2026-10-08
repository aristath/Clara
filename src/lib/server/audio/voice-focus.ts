import { currentUserId, runWithUserContext } from "../core/users"
import { getChatSession, updateChatSession } from "../chat/sessions"
import { chatVoiceSettings } from "../chat/voice-settings"
import { publishSyncAvailable } from "../sync/change-signal"

export const VOICE_FOCUS_TTL_MS = 15_000
let focus: { userId: string; clientId: string; sessionId: string; paused: boolean; expiresAt: number } | null = null
const sequences = new Map<string, number>()
let expiry: ReturnType<typeof setTimeout> | undefined

/** A visible client maintains the selected listening chat; heartbeats cannot steal another client's lease. */
export function setVoiceFocus(
	clientId: string,
	sessionId: string | null,
	claim = false,
	sequence = 0,
	paused?: boolean,
): boolean {
	const userId = currentUserId()
	if (sequence) {
		const key = `${userId}:${clientId}`
		if (sequence <= (sequences.get(key) ?? 0)) return false
		sequences.delete(key)
		sequences.set(key, sequence)
		if (sequences.size > 256) sequences.delete(sequences.keys().next().value!)
	}

	const owned = focus?.userId === userId && focus.clientId === clientId
	if (sessionId === null) {
		if (!owned) return false
		clearTimeout(expiry)
		focus = null
		publishSyncAvailable(null, "sessions")
		return true
	}
	const session = getChatSession(sessionId)
	const mode = session ? chatVoiceSettings(session).listening_mode : "disabled"
	if (mode === "disabled") return false
	if (focus && focus.expiresAt > Date.now() && !owned && !claim) return false
	// Claims also resolve older configurations with multiple listening chats.
	// Renewal never changes preferences or another client's selected chat.
	if (claim) updateChatSession(sessionId, { listening_mode: mode })
	focus = {
		userId,
		clientId,
		sessionId,
		paused: paused ?? (owned && focus?.sessionId === sessionId ? focus.paused : false),
		expiresAt: Date.now() + VOICE_FOCUS_TTL_MS,
	}
	clearTimeout(expiry)
	expiry = setTimeout(() => {
		focus = null
		publishSyncAvailable(null, "sessions")
	}, VOICE_FOCUS_TTL_MS)
	expiry.unref()
	publishSyncAvailable(null, "sessions")
	return true
}

export function focusedVoiceChat() {
	if (!focus || focus.expiresAt <= Date.now()) return null
	return { ...focus }
}

export function focusedVoiceTarget() {
	const selected = focusedVoiceChat()
	if (!selected) return null
	return runWithUserContext(selected.userId, () => {
		const session = getChatSession(selected.sessionId)
		if (!session) return null
		const mode = chatVoiceSettings(session).listening_mode
		return mode === "disabled"
			? null
			: {
					userId: selected.userId,
					sessionId: selected.sessionId,
					clientId: selected.clientId,
					mode,
					paused: selected.paused,
				}
	})
}
