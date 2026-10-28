const RELOADED_URL = "clara.web.routeChunkReload"

/** An open tab can outlive the hashed route files from its original deployment. */
export function installRouteRecovery(): void {
	window.addEventListener("vite:preloadError", (event) => {
		try {
			if (sessionStorage.getItem(RELOADED_URL) === location.href) return
			sessionStorage.setItem(RELOADED_URL, location.href)
		} catch {
			// Without persistent state, leave recovery to the page error panel rather than risk a reload loop.
			return
		}
		event.preventDefault()
		location.reload()
	})
}

/** Only a successfully committed route may allow another automatic recovery. */
export function markRouteLoaded(): void {
	try {
		sessionStorage.removeItem(RELOADED_URL)
	} catch {
		// Navigation also works when browser storage is unavailable.
	}
}
