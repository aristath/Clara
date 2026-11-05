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
	it("redirects root requests to the React app", async () => {
		const response = await createApp().request(admitted("http://localhost/"))
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe("/app/overview")
	})

	it("redirects the app root to a concrete React route", async () => {
		const response = await createApp().request(admitted("http://localhost/app"))
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe("/app/overview")
	})

	it("redirects the slash-terminated app root too", async () => {
		const response = await createApp().request(admitted("http://localhost/app/"))
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe("/app/overview")
	})

	it("serves root static files", async () => {
		const response = await createApp().request(admitted("http://localhost/robots.txt"))
		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8")
		await expect(response.text()).resolves.toContain("User-agent")
	})

	it("rejects direct requests that bypass the Go application host", async () => {
		const response = await createApp().request("http://localhost/api/health")
		expect(response.status).toBe(403)
		await expect(response.json()).resolves.toEqual({ message: "Trusted request context required" })
	})
})
