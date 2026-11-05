import { describe, expect, it } from "vitest"
import { mkdirSync, writeFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { SHARED_DIR } from "$lib/server/core/paths"
import type { HttpBindings } from "@hono/node-server"
import {
	LOCAL_SERVICE_REQUEST_HEADER,
	PROXY_LOCAL_HEADER,
	PROXY_TOKEN_HEADER,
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
	it("authenticates proxy locality independently, strips transport secrets and recovers a missing credential", () => {
		mkdirSync(SHARED_DIR, { recursive: true })
		const path = join(SHARED_DIR, "service-auth.json")
		writeFileSync(path, JSON.stringify({ token: "fixture-key" }))
		const forwarded = (peer: string, token: string, local: string) =>
			withLocalServiceRequestMarker(
				new Request("http://test/api/playbook-queue", {
					headers: {
						[PROXY_TOKEN_HEADER]: token,
						[PROXY_LOCAL_HEADER]: local,
						[LOCAL_SERVICE_REQUEST_HEADER]: "1",
						cookie: "signed=session",
					},
				}),
				env(peer),
				true,
			)
		for (const [peer, token, local, expected] of [
			["127.0.0.1", "fixture-key", "1", true],
			["127.0.0.1", "forged", "1", false],
			["127.0.0.1", "fixture-key", "0", false],
			["192.0.2.10", "fixture-key", "1", false],
		] as const) {
			const result = forwarded(peer, token, local)
			expect(isLocalServiceRequest(result)).toBe(expected)
			expect(result.headers.get(PROXY_TOKEN_HEADER)).toBeNull()
			expect(result.headers.get(PROXY_LOCAL_HEADER)).toBeNull()
			expect(result.headers.get("x-clara-service-token")).toBeNull()
			expect(result.headers.get("cookie")).toBe("signed=session")
		}
		unlinkSync(path)
		expect(isLocalServiceRequest(forwarded("127.0.0.1", "fixture-key", "1"))).toBe(false)
		writeFileSync(path, JSON.stringify({ token: "repaired-key" }))
		expect(isLocalServiceRequest(forwarded("127.0.0.1", "repaired-key", "1"))).toBe(true)
	})
	it("recognizes loopback addresses", () => {
		expect(isLoopbackAddress("127.0.0.1")).toBe(true)
		expect(isLoopbackAddress("127.42.0.9")).toBe(true)
		expect(isLoopbackAddress("::1")).toBe(true)
		expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true)
		expect(isLoopbackAddress("192.168.1.22")).toBe(false)
		expect(isLoopbackAddress(undefined)).toBe(false)
	})

	it("marks loopback requests and strips spoofed remote markers", () => {
		const local = withLocalServiceRequestMarker(new Request("http://test/api/playbook-queue"), env("127.0.0.1"))
		expect(isLocalServiceRequest(local)).toBe(true)

		const spoofed = withLocalServiceRequestMarker(
			new Request("http://test/api/playbook-queue", { headers: { [LOCAL_SERVICE_REQUEST_HEADER]: "1" } }),
			env("192.168.1.22"),
		)
		expect(isLocalServiceRequest(spoofed)).toBe(false)
	})
})
