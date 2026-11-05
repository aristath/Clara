import type { HttpBindings, Http2Bindings, ServerType } from "@hono/node-server"
import { sanitizeUserId } from "../lib/server/core/user-id"

export const LOCAL_SERVICE_REQUEST_HEADER = "x-clara-local-service-request"
export const PROXY_TOKEN_HEADER = "x-clara-proxy-token"
export const PROXY_LOCAL_HEADER = "x-clara-proxy-local"
export const PROXY_IDENTITY_HEADER = "x-clara-proxy-identity"
export const PROXY_OWNER_HEADER = "x-clara-proxy-owner"

export interface TrustedIdentity {
	userId: string
	authenticatedUserId: string
	serviceAuthenticated: boolean
	localService: boolean
}
const identities = new WeakMap<Request, TrustedIdentity>()
export function trustedIdentity(request: Request): TrustedIdentity | undefined {
	return identities.get(request)
}

// The actual listener, never a header or a service credential, supplies trust.
export function isPrivateServer(server: ServerType): boolean {
	return typeof server.address() === "string"
}
export function trustedProxyIdentity(headers: Headers, privateTransport: boolean): TrustedIdentity | undefined {
	if (!privateTransport) return
	try {
		const identity: unknown = JSON.parse(headers.get(PROXY_IDENTITY_HEADER) ?? "null")
		if (!identity || typeof identity !== "object") return
		const value = identity as TrustedIdentity
		if (
			typeof value.userId !== "string" ||
			!value.userId ||
			sanitizeUserId(value.userId) !== value.userId ||
			typeof value.authenticatedUserId !== "string" ||
			(value.authenticatedUserId !== "" &&
				(value.authenticatedUserId !== value.userId ||
					sanitizeUserId(value.authenticatedUserId) !== value.authenticatedUserId)) ||
			typeof value.serviceAuthenticated !== "boolean" ||
			typeof value.localService !== "boolean"
		)
			return
		return {
			userId: value.userId,
			authenticatedUserId: value.authenticatedUserId,
			serviceAuthenticated: value.serviceAuthenticated,
			localService: value.localService,
		}
	} catch {
		return
	}
}
export function withLocalServiceRequestMarker(
	request: Request,
	_env: HttpBindings | Http2Bindings,
	privateTransport = false,
): Request {
	const headers = new Headers(request.headers)
	const identity = trustedProxyIdentity(headers, privateTransport)
	for (const name of [...headers.keys()])
		if (name === LOCAL_SERVICE_REQUEST_HEADER || name.startsWith("x-clara-proxy-")) headers.delete(name)
	if (identity?.localService) headers.set(LOCAL_SERVICE_REQUEST_HEADER, "1")
	const forwarded = new Request(request, { headers })
	if (identity) identities.set(forwarded, identity)
	return forwarded
}
export function isLocalServiceRequest(request: Request): boolean {
	return trustedIdentity(request)?.localService === true
}
export function isOwnerRequest(request: Request, privateTransport: boolean): boolean {
	return privateTransport && request.headers.get(PROXY_OWNER_HEADER) === "1"
}
