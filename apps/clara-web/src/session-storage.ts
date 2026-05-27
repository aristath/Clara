export const ACTIVE_SESSION_KEY = "clara.activeSessionId"

export function readStoredActiveSessionId(): string | null {
	if (typeof window === "undefined") return null
	return window.localStorage.getItem(ACTIVE_SESSION_KEY)
}

export function writeStoredActiveSessionId(id: string | null) {
	if (typeof window === "undefined") return
	if (id) window.localStorage.setItem(ACTIVE_SESSION_KEY, id)
	else window.localStorage.removeItem(ACTIVE_SESSION_KEY)
}
