import { createClaraClient as createClient, EXPECTED_USER_HEADER, ClaraApiError } from "./src/browser/client.js"
import { setExpectedRequestUser as setWorkbenchUser } from "./src/client.js"
let profile = null,
	revoked = false
/** A native document owns one account, including persistent global controls and late replies. */
export function bindNativeAccount(userId) {
	if (revoked) throw new ClaraApiError("Profile changed. Refresh this page before continuing.", 409, "")
	if (profile && profile !== userId) {
		if (!revoked) {
			revoked = true
			const event = new CustomEvent("clara-account-changed", { cancelable: true })
			if (window.dispatchEvent(event)) location.reload()
		}
		throw new ClaraApiError("Profile changed. Refresh this page before continuing.", 409, "")
	}
	if (userId) profile = userId
}
export function setExpectedRequestUser(userId) {
	if (userId) bindNativeAccount(userId)
	setWorkbenchUser(userId)
}
export function createClaraClient(options = {}) {
	const request = options.fetcher ?? fetch
	const client = createClient({
		...options,
		fetcher: (input, init = {}) => {
			const headers = new Headers(init.headers),
				url = new URL(input instanceof Request ? input.url : input, location.href)
			if (
				profile &&
				url.origin === location.origin &&
				url.pathname.startsWith("/api/") &&
				!headers.has(EXPECTED_USER_HEADER)
			)
				headers.set(EXPECTED_USER_HEADER, profile)
			return request(input, { ...init, headers })
		},
	})
	const status = client.auth.status
	client.auth.status = async () => {
		const auth = await status()
		if (auth.authenticated && auth.activeUserId) bindNativeAccount(auth.activeUserId)
		else if (auth.authenticated === false) bindNativeAccount(null)
		return auth
	}
	return client
}
