import { EXPECTED_USER_HEADER } from "../../packages/clara-shared/src/client"
import { createClaraClient } from "./account"
/** Each settings editor binds to the account that loaded its draft. */
export function createSettingsAccess() {
	let profile: string | null = null
	const client = createClaraClient({
		fetcher: (input, init = {}) => {
			const headers = new Headers(init.headers)
			if (profile) headers.set(EXPECTED_USER_HEADER, profile)
			const url = new URL(input instanceof Request ? input.url : input, location.href)
			// Template preview may load a model; a host performance may exceed a metadata deadline.
			const longAction =
				init.method === "POST" &&
				(url.pathname === "/api/settings/model-templates" ||
					url.pathname.startsWith("/api/audio/sounds/playback"))
			const signals = [
				...(longAction ? [] : [AbortSignal.timeout(45_000)]),
				...(init.signal ? [init.signal] : []),
			]
			return fetch(input, {
				...init,
				headers,
				signal: signals.length ? AbortSignal.any(signals) : undefined,
			})
		},
	})
	return {
		client,
		async authorize() {
			const auth = await client.auth.status()
			if (!auth.authenticated || !auth.activeUserId || (profile && profile !== auth.activeUserId)) {
				throw Object.assign(Error("Profile changed. Refresh settings before continuing."), { status: 409 })
			}
			profile ??= auth.activeUserId
			return profile
		},
		scopeError(error: unknown) {
			const value = error as { status?: number; message?: string }
			if (value?.status === 401 || (value?.status === 409 && value.message?.includes("Profile changed"))) {
				window.dispatchEvent(new CustomEvent("chat-access-revoked", { detail: {} }))
				return true
			}
			return false
		},
	}
}
