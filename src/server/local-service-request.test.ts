import { describe, expect, it } from "vitest"
import type { HttpBindings } from "@hono/node-server"
import {
	LOCAL_SERVICE_REQUEST_HEADER,
	PROXY_IDENTITY_HEADER,
	PROXY_OWNER_HEADER,
	trustedIdentity,
	trustedProxyIdentity,
	withLocalServiceRequestMarker,
	isOwnerRequest,
	isLocalServiceRequest,
} from "./local-service-request"
const env = { incoming: { socket: { remoteAddress: "127.0.0.1" } } } as unknown as HttpBindings
const identity = { userId: "user-2", authenticatedUserId: "user-2", serviceAuthenticated: false, localService: false }
function request(value: unknown = identity) {
	return new Request("http://test/api/settings", {
		headers: {
			[PROXY_IDENTITY_HEADER]: JSON.stringify(value),
			[PROXY_OWNER_HEADER]: "1",
			"x-clara-proxy-token": "supplied-service-key",
			"x-clara-proxy-extra": "discard",
			[LOCAL_SERVICE_REQUEST_HEADER]: "1",
			cookie: "signed=session",
		},
	})
}
describe("private owner transport context", () => {
	it("never accepts TCP assertions, even with a service key and loopback peer", () => {
		const input = request()
		expect(trustedIdentity(withLocalServiceRequestMarker(input, env, false))).toBeUndefined()
		expect(isOwnerRequest(input, false)).toBe(false)
	})
	it("accepts context only over the private listener and strips every proxy assertion", () => {
		const input = request(),
			forwarded = withLocalServiceRequestMarker(input, env, true)
		expect(trustedIdentity(forwarded)).toEqual(identity)
		expect([...forwarded.headers.keys()].some((name) => name.startsWith("x-clara-proxy-"))).toBe(false)
		expect(forwarded.headers.get("cookie")).toBe("signed=session")
		expect(isLocalServiceRequest(forwarded)).toBe(false)
		expect(isOwnerRequest(input, true)).toBe(true)
		const ordinary = new Request(input)
		ordinary.headers.delete(PROXY_OWNER_HEADER)
		expect(isOwnerRequest(ordinary, true)).toBe(false)
	})
	it("preserves Go's local provenance without deriving it from the Unix peer", () => {
		expect(
			isLocalServiceRequest(
				withLocalServiceRequestMarker(request({ ...identity, localService: true }), env, true),
			),
		).toBe(true)
	})
	it.each([
		null,
		{},
		{ ...identity, userId: "../user-2" },
		{ ...identity, authenticatedUserId: "user-1" },
		{ ...identity, serviceAuthenticated: "true" },
	])("rejects malformed identity %j", (input) => {
		expect(trustedProxyIdentity(request(input).headers, true)).toBeUndefined()
	})
})
