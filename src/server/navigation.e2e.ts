import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

let directory: string, baseURL: string, server: ServerType, browser: Browser
let authenticated: BrowserContext

beforeAll(async () => {
	directory = join(mkdtempSync(join(tmpdir(), "clara-navigation-")), ".clara")
	mkdirSync(directory, { recursive: true })
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		PLAYBOOKS_DIR: join(directory, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "user-1",
	}))
	vi.doMock("$lib/server/audio/voice-listener", () => ({
		configureVoiceListener: () => Promise.resolve(),
		voiceListenerStatus: () => ({ phase: "idle", mode: "disabled", owned: false }),
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	const { saveDeviceSettings } = await import("$lib/server/core/settings-test-support")
	await saveDeviceSettings({
		defaultModel: "fixture-only",
		llmBaseUrl: "http://127.0.0.1:1/v1",
		llmApiKey: "fixture-only",
		contextSize: 262144,
		mcpServers: [],
	})
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { createChatSession, appendChatMessage } = await import("$lib/server/chat/sessions")
	runWithUserContext("user-1", () => {
		const chat = createChatSession("Navigation fixture")
		appendChatMessage(chat.id, "assistant", "Navigation test reply.")
	})
	browser = await chromium.launch({ headless: true })
	authenticated = await browser.newContext({ baseURL })
	const login = await authenticated.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
}, 120_000)

afterAll(async () => {
	await authenticated?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (directory) rmSync(join(directory, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/audio/voice-listener")
})

async function openChat() {
	const context = await browser.newContext({ baseURL, storageState: await authenticated.storageState() })
	const page = await context.newPage()
	await page.goto("/app/chat")
	await page.getByText("Navigation test reply.", { exact: true }).waitFor()
	return { context, page }
}

async function navigateToPlaybooks(page: Page) {
	await page.getByRole("button", { name: "Open navigation", exact: true }).click()
	await page.getByRole("button", { name: "More", exact: true }).click()
	await page.getByRole("button", { name: "Playbooks", exact: true }).click()
}

it("navigates from chat through More to Playbooks without a refresh", async () => {
	const { context, page } = await openChat()
	try {
		const errors: string[] = []
		page.on("pageerror", (error) => errors.push(error.message))
		await navigateToPlaybooks(page)
		await page.locator(".playbook-workbench").waitFor()
		expect(errors).toEqual([])
	} finally {
		await context.close()
	}
})

it("recovers the destination when an old tab requests a missing route chunk", async () => {
	const { context, page } = await openChat()
	try {
		let failures = 0
		let reloads = 0
		page.on("request", (request) => {
			if (request.isNavigationRequest() && request.url().endsWith("/app/playbooks")) reloads++
		})
		await page.route("**/assets/Playbooks-*.js", async (route) => {
			if (failures++ === 0) await route.fulfill({ status: 404, body: "Old deployment chunk removed" })
			else await route.continue()
		})
		await navigateToPlaybooks(page)
		await page.locator(".playbook-workbench").waitFor({ timeout: 10_000 })
		expect(failures).toBe(2)
		expect(reloads).toBe(1)
	} finally {
		await context.close()
	}
})

it("keeps navigation usable instead of going blank or repeatedly reloading when a chunk stays unavailable", async () => {
	const { context, page } = await openChat()
	try {
		let reloads = 0
		page.on("request", (request) => {
			if (request.isNavigationRequest() && request.url().endsWith("/app/playbooks")) reloads++
		})
		await page.route("**/assets/Playbooks-*.js", (route) =>
			route.fulfill({ status: 404, body: "Route remains unavailable" }),
		)
		await navigateToPlaybooks(page)
		await page.getByRole("button", { name: "Reload page", exact: true }).waitFor({ timeout: 10_000 })
		expect(reloads).toBe(1)
		await page.getByRole("button", { name: "Open navigation", exact: true }).click()
		await page.getByRole("button", { name: "Chat", exact: true }).click()
		await page.getByText("Navigation test reply.", { exact: true }).waitFor()
		expect(reloads).toBe(1)
	} finally {
		await context.close()
	}
})

it("opens Memories in the standalone Songya admin without leaving Clara", async () => {
	const { context, page } = await openChat()
	try {
		await context.route("http://127.0.0.1:8664/", (route) =>
			route.fulfill({
				contentType: "text/html",
				body: "<h1>Songya admin</h1>",
			}),
		)
		await page.getByRole("button", { name: "Open navigation", exact: true }).click()
		await page.getByRole("button", { name: "More", exact: true }).click()
		for (const viewport of [
			{ width: 1280, height: 900 },
			{ width: 390, height: 844 },
		]) {
			await page.setViewportSize(viewport)
			const link = page.getByRole("link", { name: "Memories", exact: true })
			expect(await link.getAttribute("href")).toBe("http://127.0.0.1:8664/")
			const opened = page.waitForEvent("popup")
			await link.click()
			const admin = await opened
			await admin.getByRole("heading", { name: "Songya admin" }).waitFor()
			expect(admin.url()).toBe("http://127.0.0.1:8664/")
			expect(page.url()).toBe(`${baseURL}/app/more`)
			await admin.close()
		}
	} finally {
		await context.close()
	}
})
