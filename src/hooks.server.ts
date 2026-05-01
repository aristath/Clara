import type { Handle } from "@sveltejs/kit"

// SvelteKit's CSRF check rejects form-content POST/PUT/PATCH/DELETE when
// the Origin header doesn't match url.origin. On a LAN-only deployment that
// can mismatch — e.g. device reaches the server by mDNS hostname while
// adapter-node sees url.origin as the IP, or the reverse. For private-
// network origins we rewrite Origin to match url.origin so the check
// passes. Stripping Origin instead would FAIL the check (the comparison
// treats null as a mismatch).
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/

export const handle: Handle = async ({ event, resolve }) => {
	const origin = event.request.headers.get("origin")
	if (origin && LOCAL_ORIGIN.test(origin)) {
		const headers = new Headers(event.request.headers)
		headers.set("origin", event.url.origin)
		event.request = new Request(event.request, { headers })
	}
	return resolve(event)
}
