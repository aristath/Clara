import { describe, expect, it } from "vitest"
import {
	SERVICE_TOKEN_HEADER,
	SERVICE_USER_HEADER,
	isServiceRequestAuthenticated,
	resolveRequestUserId,
	serviceUserIdFromRequest,
} from "./service-auth"

const token = "test-service-token"

describe("service auth", () => {
	it("accepts the service token header", () => {
		const request = new Request("http://test.local/api/chat", {
			headers: { [SERVICE_TOKEN_HEADER]: token },
		})
		expect(isServiceRequestAuthenticated(request, token)).toBe(true)
	})

	it("accepts a bearer token", () => {
		const request = new Request("http://test.local/api/chat", {
			headers: { authorization: `Bearer ${token}` },
		})
		expect(isServiceRequestAuthenticated(request, token)).toBe(true)
	})

	it("reads the service user header without authenticating it", () => {
		const request = new Request("http://test.local/api/chat", {
			headers: { [SERVICE_USER_HEADER]: "user-2" },
		})
		expect(serviceUserIdFromRequest(request)).toBe("user-2")
	})

	it("uses the service user only after service auth succeeds", () => {
		const request = new Request("http://test.local/api/chat", {
			headers: { [SERVICE_USER_HEADER]: "user-2" },
		})
		expect(
			resolveRequestUserId({
				authenticatedUserId: null,
				fallbackUserId: "user-1",
				request,
				serviceAuthenticated: true,
			}),
		).toBe("user-2")
		expect(
			resolveRequestUserId({
				authenticatedUserId: null,
				fallbackUserId: "user-1",
				request,
				serviceAuthenticated: false,
			}),
		).toBe("user-1")
	})

	it("prefers browser auth over service user", () => {
		const request = new Request("http://test.local/api/chat", {
			headers: { [SERVICE_USER_HEADER]: "user-2" },
		})
		expect(
			resolveRequestUserId({
				authenticatedUserId: "user-1",
				fallbackUserId: "user",
				request,
				serviceAuthenticated: true,
			}),
		).toBe("user-1")
	})

	it("rejects missing or invalid tokens", () => {
		const request = new Request("http://test.local/api/chat")
		expect(isServiceRequestAuthenticated(request, token)).toBe(false)

		const badRequest = new Request("http://test.local/api/chat", {
			headers: { [SERVICE_TOKEN_HEADER]: "bad" },
		})
		expect(isServiceRequestAuthenticated(badRequest, token)).toBe(false)
	})
})
