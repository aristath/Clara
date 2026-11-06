import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
let directory: string, server: ServerType, browser: Browser, context: BrowserContext, baseURL: string, sessionId: string
const title = "Privacy browser fixture",
	message = "Private fixture message α🙂",
	password = "Synthetic private password α🙂"
beforeAll(async () => {
	directory = join(mkdtempSync(join(tmpdir(), "clara-privacy-e2e-")), ".clara")
	mkdirSync(directory, { recursive: true })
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
	await seedProfiles([
		{ id: "user-1", label: "John" },
		{ id: "other", label: "Other" },
	])
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	const { saveDeviceSettings, loadDeviceSettings } = await import("$lib/server/core/settings-test-support")
	await saveDeviceSettings({ ...loadDeviceSettings(), llmBaseUrl: "http://127.0.0.1:1/v1", mcpServers: [] })
	const { createChatSession, appendChatMessage } = await import("$lib/server/chat/sessions")
	sessionId = createChatSession(title).id
	appendChatMessage(sessionId, "user", message)
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	await context.addInitScript((id) => localStorage.setItem("clara.activeSessionId", id), sessionId)
})
afterAll(async () => {
	await context?.close()
	await browser?.close()
	if (server) {
		if ("closeAllConnections" in server) server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
	if (directory) rmSync(join(directory, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})
for (const viewport of [
	{ width: 1280, height: 900 },
	{ width: 390, height: 844 },
]) {
	it(`protects, unlocks, relocks and makes a conversation public at ${viewport.width}px`, async () => {
		const page = await context.newPage()
		await page.setViewportSize(viewport)
		try {
			await page.goto("/app/chat")
			await page.getByText(message, { exact: true }).waitFor()
			const option = async (name: string) => {
				await page.getByRole("button", { name: "Chat options", exact: true }).click()
				await page
					.getByRole("dialog", { name: "Chat options", exact: true })
					.getByRole("button", { name, exact: true })
					.click()
			}
			await option("Make private")
			let dialog = page.getByRole("dialog", { name: "Make chat private", exact: true })
			await dialog.getByLabel("Chat password", { exact: true }).fill(password)
			await dialog.getByLabel("Confirm chat password", { exact: true }).fill(password)
			await dialog.getByRole("button", { name: "Make private", exact: true }).click()
			await dialog.waitFor({ state: "hidden" })
			await expect.poll(() => page.getByText(message, { exact: true }).count()).toBe(0)
			expect((await context.request.get(`/api/sessions/${sessionId}/messages`)).status()).toBe(423)
			const response = await context.request.get(`/api/sessions/${sessionId}`)
			const summary = (await response.json()) as { name: string; private: boolean; locked: boolean }
			expect(summary).toMatchObject({ private: true, locked: true })
			expect(summary.name).toMatch(/^[a-f0-9]{64}$/)
			expect(JSON.stringify(summary)).not.toContain(password)
			expect(JSON.stringify(summary)).not.toContain('"password"')
			await page.reload()
			await option("Unlock")
			dialog = page.getByRole("dialog", { name: "Unlock private chat", exact: true })
			await dialog.getByLabel("Chat password", { exact: true }).fill("wrong")
			await dialog.getByRole("button", { name: "Unlock", exact: true }).click()
			await dialog.getByText("Incorrect password", { exact: true }).waitFor()
			await dialog.getByLabel("Chat password", { exact: true }).fill(password)
			await dialog.getByRole("button", { name: "Unlock", exact: true }).click()
			await page.getByText(message, { exact: true }).waitFor()
			await page.reload()
			await page.getByText(message, { exact: true }).waitFor()
			await option("Lock")
			await expect.poll(() => page.getByText(message, { exact: true }).count()).toBe(0)
			expect((await context.request.get(`/api/sessions/${sessionId}/messages`)).status()).toBe(423)
			expect((await context.request.post(`/api/sessions/${sessionId}/unlock`, { data: { password } })).ok()).toBe(
				true,
			)
			await page.reload()
			await page.getByText(message, { exact: true }).waitFor()
			await option("Remove privacy")
			await page
				.getByRole("dialog", { name: "Remove privacy", exact: true })
				.getByRole("button", { name: "Remove privacy", exact: true })
				.click()
			await expect
				.poll(async () => (await (await context.request.get(`/api/sessions/${sessionId}`)).json()) as unknown)
				.toMatchObject({ name: title, private: false, locked: false })
			const other = await browser.newContext({ baseURL })
			try {
				expect(
					(await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })).ok(),
				).toBe(true)
				expect((await other.request.get(`/api/sessions/${sessionId}/messages`)).status()).toBe(404)
			} finally {
				await other.close()
			}
		} finally {
			await page.close()
		}
	})
}
