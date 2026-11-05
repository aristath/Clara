import type { Http2Bindings, HttpBindings } from "@hono/node-server"
import { serviceAuthToken, tokenMatches } from "../lib/server/core/service-auth"

export const LOCAL_SERVICE_REQUEST_HEADER = "x-clara-local-service-request"
export const PROXY_TOKEN_HEADER = "x-clara-proxy-token"
export const PROXY_LOCAL_HEADER = "x-clara-proxy-local"

export function withLocalServiceRequestMarker(
	request: Request,
	env: HttpBindings | Http2Bindings,
	legacyProxyMode = false,
): Request {
	const headers = new Headers(request.headers)
	const token = legacyProxyMode ? serviceAuthToken() : null
	const verifiedLocal =
		!legacyProxyMode ||
		(token && headers.get(PROXY_LOCAL_HEADER) === "1" && tokenMatches(headers.get(PROXY_TOKEN_HEADER), token))
	headers.delete(LOCAL_SERVICE_REQUEST_HEADER)
	headers.delete(PROXY_TOKEN_HEADER)
	headers.delete(PROXY_LOCAL_HEADER)
	if (verifiedLocal && isLoopbackAddress(env.incoming.socket.remoteAddress)) {
		headers.set(LOCAL_SERVICE_REQUEST_HEADER, "1")
	}
	return new Request(request, { headers })
}

export function isLocalServiceRequest(request: Request): boolean {
	return request.headers.get(LOCAL_SERVICE_REQUEST_HEADER) === "1"
}

export function isLoopbackAddress(address: string | undefined): boolean {
	if (!address) return false
	const normalized = address.trim().toLowerCase()
	if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true
	const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized
	const parts = ipv4.split(".")
	if (parts.length !== 4 || parts[0] !== "127") return false
	return parts.every((part) => {
		if (!/^\d+$/.test(part)) return false
		const value = Number(part)
		return value >= 0 && value <= 255
	})
}
