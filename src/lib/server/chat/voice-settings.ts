import type { VoiceListeningMode } from "../../../../apps/clara-ui/src/browser/index.js"
import { parseSessionMetadata, sessionIsLocked } from "./privacy"

export interface VoiceSession {
	id: string
	meta?: string | null
	archived_at?: number | null
}

/** Preferences belong to each chat; the foreground lease decides microphone ownership. */
export function chatVoiceSettings(session: VoiceSession) {
	const mode = parseSessionMetadata(session.meta).listening_mode
	const listening_mode: VoiceListeningMode =
		!session.archived_at && !sessionIsLocked({ ...session, name: "" }) && (mode === "wake" || mode === "always-on")
			? mode
			: "disabled"
	return { listening_mode }
}
