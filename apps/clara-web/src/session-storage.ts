const ACTIVE_SESSION_KEY = "clara.activeSessionId"

export function readStoredActiveSessionId(): string | null {
	if (typeof window === "undefined") return null
	const url = new URL(window.location.href)
	const requested = url.pathname.endsWith("/chat") ? url.searchParams.get("session") : null
	if (requested && /^[a-zA-Z0-9_-]{1,180}$/.test(requested)) {
		window.localStorage.setItem(ACTIVE_SESSION_KEY, requested)
		url.searchParams.delete("session")
		window.history.replaceState(window.history.state, "", url)
		return requested
	}
	return window.localStorage.getItem(ACTIVE_SESSION_KEY)
}

export function writeStoredActiveSessionId(id: string | null) {
	if (typeof window === "undefined") return
	if (id) window.localStorage.setItem(ACTIVE_SESSION_KEY, id)
	else window.localStorage.removeItem(ACTIVE_SESSION_KEY)
}
