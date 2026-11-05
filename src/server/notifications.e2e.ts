import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type CDPSession } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { firebaseConfig } from "$lib/server/notifications/firebase"

let directory: string, server: ServerType, browser: Browser, context: BrowserContext, baseURL: string
beforeAll(async () => {
	directory = join(mkdtempSync(join(tmpdir(), "clara-push-e2e-")), ".clara")
	mkdirSync(directory, { recursive: true })
	mkdirSync(join(directory, "shared"), { recursive: true })
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		PLAYBOOKS_DIR: join(directory, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const { seedProfiles } = await import("./test-profiles")
	await seedProfiles([{ id: "user-1", label: "John" }])
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	await context.grantPermissions(["notifications"], { origin: baseURL })
})
afterAll(async () => {
	await context?.close()
	await browser?.close()
	if (server) {
		if ("closeAllConnections" in server) server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
	if (directory) rmSync(join(directory, ".."), { recursive: true, force: true })
})

it("serves an active messaging worker, requests an authenticated background alert and suppresses it after logout", async () => {
	expect((await context.request.get("/api/push/config")).status()).toBe(401)
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	const page = await context.newPage()
	await page.goto("/app/connect")
	await page.getByRole("button", { name: "Enable notifications", exact: true }).waitFor()
	const script = await context.request.get("/app/firebase-messaging-sw.js")
	expect(script.headers()["content-type"]).toContain("javascript")
	expect(script.headers()["cache-control"]).toBe("no-store")
	const endpoint = await context.request.post("/api/push/subscriptions", {
		data: { id: "e2e_installation_1234", fid: "firebase_e2e_installation", platform: "web", userId: "user-1" },
	})
	expect(endpoint.ok()).toBe(true)
	const binding = (await endpoint.json()) as { id: string; binding: string }
	const cdp: CDPSession = await context.newCDPSession(page)
	let registrationId = ""
	cdp.on(
		"ServiceWorker.workerRegistrationUpdated",
		(event: { registrations: { registrationId: string; scopeURL: string }[] }) => {
			registrationId =
				event.registrations.find((row) => row.scopeURL === `${baseURL}/app/`)?.registrationId ?? registrationId
		},
	)
	await cdp.send("ServiceWorker.enable")
	await page.evaluate(async () => {
		await navigator.serviceWorker.register("/app/firebase-messaging-sw.js", { scope: "/app/", type: "module" })
		await navigator.serviceWorker.ready
	})
	await expect.poll(() => registrationId).not.toBe("")
	const worker = context.serviceWorkers().find((worker) => worker.url().endsWith("firebase-messaging-sw.js"))!
	expect(worker).toBeTruthy()
	// Headless Chromium has no OS notification display; record calls at that boundary.
	await worker.evaluate(() => {
		const scope = globalThis as unknown as {
			registration: ServiceWorkerRegistration
			fetch: typeof fetch
			displayed: { title: string; tag?: string; body?: string }[]
			denied: number
		}
		scope.displayed = []
		scope.denied = 0
		scope.registration.showNotification = (title, options) => {
			scope.displayed.push({ title, tag: options?.tag, body: options?.body })
			return Promise.resolve()
		}
		const original = scope.fetch.bind(scope)
		scope.fetch = async (...args) => {
			const response = await original(...args)
			if (!response.ok || !((await response.clone().json()) as { active?: boolean }).active) scope.denied++
			return response
		}
	})
	const notifications = () =>
		worker.evaluate(
			() => (globalThis as unknown as { displayed: { title: string; tag?: string; body?: string }[] }).displayed,
		)

	await page.goto("about:blank")
	const push = (tag: string) =>
		cdp.send("ServiceWorker.deliverPushMessage", {
			origin: baseURL,
			registrationId,
			data: JSON.stringify({ from: firebaseConfig().web.messagingSenderId, data: { ...binding, tag } }),
		})
	await push("clara-test-1")
	await expect
		.poll(notifications)
		.toContainEqual({ tag: "clara-test-1", title: "Clara", body: "You have a new notification in Clara." })
	expect((await context.request.post("/api/auth/logout")).ok()).toBe(true)
	await push("clara-test-2")
	await expect
		.poll(() => worker.evaluate(() => (globalThis as unknown as { denied: number }).denied))
		.toBeGreaterThan(0)
	expect(await notifications()).not.toContainEqual(expect.objectContaining({ tag: "clara-test-2" }))
})
