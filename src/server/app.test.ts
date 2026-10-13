import { describe, expect, it } from "vitest"
import { createApp, isLocalInternalApiRoute } from "./app"

describe("Hono app", () => {
	it("redirects root requests to the React app", async () => {
		const response = await createApp().request("http://localhost/")
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe("/app/overview")
	})

	it("redirects the app root to a concrete React route", async () => {
		const response = await createApp().request("http://localhost/app")
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe("/app/overview")
	})

	it("redirects the slash-terminated app root too", async () => {
		const response = await createApp().request("http://localhost/app/")
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe("/app/overview")
	})

	it("serves root static files", async () => {
		const response = await createApp().request("http://localhost/robots.txt")
		expect(response.status).toBe(200)
		expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8")
		await expect(response.text()).resolves.toContain("User-agent")
	})

	it("keeps protected API routes behind auth", async () => {
		const response = await createApp().request("http://localhost/api/health")
		expect(response.status).toBe(401)
		await expect(response.json()).resolves.toEqual({ message: "Login required" })
	})

	it("only allows local service auth for task-internal API routes", () => {
		expect(isLocalInternalApiRoute("/api/playbook-queue")).toBe(true)
		expect(isLocalInternalApiRoute("/api/scheduler")).toBe(false)
		expect(isLocalInternalApiRoute("/api/memory/dedup-store")).toBe(true)
		expect(isLocalInternalApiRoute("/api/memory/memories")).toBe(true)
		expect(isLocalInternalApiRoute("/api/chat/media")).toBe(true)
		expect(isLocalInternalApiRoute("/api/chat/attachments")).toBe(false)
		expect(isLocalInternalApiRoute("/api/health")).toBe(false)
		expect(isLocalInternalApiRoute("/api/playbooks/example/run")).toBe(false)
	})
})
