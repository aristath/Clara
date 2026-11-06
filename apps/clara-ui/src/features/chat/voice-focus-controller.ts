import { clientId } from "@clara/shared"
import { readVoicePause, subscribeVoicePause, toggleStoredVoicePause } from "./voice-pause-storage"

type FocusVoice = (
	id: string,
	session: string | null,
	sequence: number,
	claim?: boolean,
	paused?: boolean,
) => Promise<{ accepted: boolean }>

/** One foreground lease. Sequence numbers survive session changes and effect restarts. */
export function createVoiceFocus(focusVoice: FocusVoice, id = clientId("voice")) {
	let sequence = 0
	let sessionId: string | null = null
	let cleanup: (() => void) | undefined
	const release = () => {
		void focusVoice(id, null, ++sequence).catch(() => undefined)
	}
	const renew = (claim = false) => {
		if (!sessionId) return
		if (document.visibilityState === "hidden") return release()
		void focusVoice(id, sessionId, ++sequence, claim, readVoicePause(sessionId)).catch(() => undefined)
	}
	const stop = () => {
		cleanup?.()
		cleanup = undefined
		if (sessionId) release()
		sessionId = null
	}
	return {
		clientId: id,
		start(next: string | null) {
			if (next === sessionId) return
			stop()
			sessionId = next
			if (!next) return
			const activate = () => renew(true)
			const visibility = () => (document.visibilityState === "hidden" ? release() : activate())
			const heartbeat = setInterval(() => renew(), 5000)
			const unsubscribePause = subscribeVoicePause(activate)
			document.addEventListener("visibilitychange", visibility)
			window.addEventListener("focus", activate)
			window.addEventListener("pagehide", release)
			cleanup = () => {
				clearInterval(heartbeat)
				unsubscribePause()
				document.removeEventListener("visibilitychange", visibility)
				window.removeEventListener("focus", activate)
				window.removeEventListener("pagehide", release)
			}
			activate()
		},
		stop,
		togglePaused() {
			if (sessionId) toggleStoredVoicePause(sessionId)
		},
	}
}
