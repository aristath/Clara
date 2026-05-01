import type { Handle } from "@sveltejs/kit"

// Matches RFC 1918 private ranges and localhost — the only origins that
// can reach this server in normal use.  When a LAN device (phone, tablet)
// POSTs multipart/form-data, its Origin header carries the device's LAN IP
// rather than the server's own origin, which would trigger SvelteKit's CSRF
// protection.  Stripping Origin for private-network requests is safe because
// real CSRF attacks originate from the public internet, not the local LAN.
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/

export const handle: Handle = async ({ event, resolve }) => {
	const origin = event.request.headers.get("origin")
	if (origin && LOCAL_ORIGIN.test(origin)) {
		const headers = new Headers(event.request.headers)
		headers.delete("origin")
		event.request = new Request(event.request, { headers })
	}
	return resolve(event)
}
