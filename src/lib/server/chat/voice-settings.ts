import type { VoiceListeningMode } from "@clara/shared"
import { parseSessionMetadata, sessionIsLocked } from "./privacy"

export interface VoiceSession {
	id: string
	meta?: string | null
	archived_at?: number | null
}

export function sessionTtsEnabled(session: VoiceSession | null): boolean {
	return (
		!!session &&
		!sessionIsLocked({ ...session, name: "" }) &&
		parseSessionMetadata(session.meta).tts_enabled === true
	)
}

/** Preferences belong to each chat; the foreground lease decides microphone ownership. */
export function chatVoiceSettings(session: VoiceSession) {
	const mode = parseSessionMetadata(session.meta).listening_mode
	const listening_mode: VoiceListeningMode =
		!session.archived_at && !sessionIsLocked({ ...session, name: "" }) && (mode === "wake" || mode === "always-on")
			? mode
			: "disabled"
	return { tts_enabled: sessionTtsEnabled(session), listening_mode }
}
