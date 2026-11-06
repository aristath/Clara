import { describe, expect, it } from "vitest"
import { createApp } from "./app"
import type { HttpBindings } from "@hono/node-server"
import { withLocalServiceRequestMarker, PROXY_IDENTITY_HEADER } from "./local-service-request"
function admitted(url: string) {
	return withLocalServiceRequestMarker(
		new Request(url, {
			headers: {
				[PROXY_IDENTITY_HEADER]: JSON.stringify({
					userId: "user-1",
					authenticatedUserId: "",
					serviceAuthenticated: false,
					localService: false,
				}),
			},
		}),
		{} as HttpBindings,
		true,
	)
}

describe("Hono app", () => {
	it("leaves pages and static assets to the Go native host", async () => {
		for (const path of ["/", "/app", "/app/", "/robots.txt"]) {
			const response = await createApp().request(admitted("http://localhost" + path))
			expect(response.status).toBe(404)
		}
	})

	it("rejects direct requests that bypass the Go application host", async () => {
		const response = await createApp().request("http://localhost/api/health")
		expect(response.status).toBe(403)
		await expect(response.json()).resolves.toEqual({ message: "Trusted request context required" })
	})
})
