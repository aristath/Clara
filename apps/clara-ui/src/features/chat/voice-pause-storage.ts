const PREFIX = "clara.voicePaused:"
const CHANGE = "clara-voice-pause-change"
const fallback = new Map<string, boolean>()

export function readVoicePause(sessionId: string | null): boolean {
	if (!sessionId || typeof window === "undefined") return false
	try {
		return window.localStorage.getItem(PREFIX + sessionId) === "true"
	} catch {
		return fallback.get(sessionId) ?? false
	}
}

export function toggleStoredVoicePause(sessionId: string): void {
	const paused = !readVoicePause(sessionId)
	fallback.set(sessionId, paused)
	try {
		if (paused) window.localStorage.setItem(PREFIX + sessionId, "true")
		else window.localStorage.removeItem(PREFIX + sessionId)
	} catch {
		// Restricted browser storage still permits a pause for this page's lifetime.
	}
	window.dispatchEvent(new Event(CHANGE))
}

export function subscribeVoicePause(listener: () => void): () => void {
	const storage = (event: StorageEvent) => {
		if (event.key === null || event.key.startsWith(PREFIX)) listener()
	}
	window.addEventListener("storage", storage)
	window.addEventListener(CHANGE, listener)
	return () => {
		window.removeEventListener("storage", storage)
		window.removeEventListener(CHANGE, listener)
	}
}
