import { describe, expect, it } from "vitest"
import type { HttpBindings } from "@hono/node-server"
import {
	LOCAL_SERVICE_REQUEST_HEADER,
	isLoopbackAddress,
	isLocalServiceRequest,
	withLocalServiceRequestMarker,
} from "./local-service-request"

function env(remoteAddress: string | undefined): HttpBindings {
	return {
		incoming: { socket: { remoteAddress } },
		outgoing: {},
	} as unknown as HttpBindings
}

describe("local service request marker", () => {
	it("recognizes loopback addresses", () => {
		expect(isLoopbackAddress("127.0.0.1")).toBe(true)
		expect(isLoopbackAddress("127.42.0.9")).toBe(true)
		expect(isLoopbackAddress("::1")).toBe(true)
		expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true)
		expect(isLoopbackAddress("192.168.1.22")).toBe(false)
		expect(isLoopbackAddress(undefined)).toBe(false)
	})

	it("marks loopback requests and strips spoofed remote markers", () => {
		const local = withLocalServiceRequestMarker(new Request("http://test/api/memory/memories"), env("127.0.0.1"))
		expect(isLocalServiceRequest(local)).toBe(true)

		const spoofed = withLocalServiceRequestMarker(
			new Request("http://test/api/memory/memories", { headers: { [LOCAL_SERVICE_REQUEST_HEADER]: "1" } }),
			env("192.168.1.22"),
		)
		expect(isLocalServiceRequest(spoofed)).toBe(false)
	})
})
