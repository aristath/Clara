import type { Http2Bindings, HttpBindings } from "@hono/node-server"

export const LOCAL_SERVICE_REQUEST_HEADER = "x-clara-local-service-request"

export function withLocalServiceRequestMarker(
	request: Request,
	env: HttpBindings | Http2Bindings,
): Request {
	const headers = new Headers(request.headers)
	headers.delete(LOCAL_SERVICE_REQUEST_HEADER)
	if (isLoopbackAddress(env.incoming.socket.remoteAddress)) {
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
