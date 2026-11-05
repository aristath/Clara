import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { Message, SessionRow } from "@clara/shared"

let directory: string, server: ServerType, browser: Browser, baseURL: string
const contexts: BrowserContext[] = []
beforeAll(async () => {
	directory = join(mkdtempSync(join(tmpdir(), "clara-unread-")), ".clara")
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
	vi.doMock("$lib/server/chat/compaction-service", async (original) => ({
		...(await original<typeof import("$lib/server/chat/compaction-service")>()),
		queueChatCompaction: () => false,
	}))
	vi.doMock("$lib/server/audio/voice-listener", () => ({
		configureVoiceListener: () => Promise.resolve(),
		shutdownVoiceListener: () => Promise.resolve(),
		stopVoiceListener: () => Promise.resolve(),
		voiceListenerStatus: () => ({
			phase: "disabled",
			mode: "disabled",
			partial: "",
			error: "",
			owned: false,
			wakeDetected: false,
			sessionId: null,
			clientId: null,
			utteranceId: null,
		}),
	}))
	const { seedProfiles } = await import("./test-profiles")
	await seedProfiles([
		{ id: "user-1", label: "John" },
		{ id: "user-2", label: "Mary" },
	])
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	const { saveDeviceSettings, loadDeviceSettings } = await import("$lib/server/core/settings-test-support")
	await saveDeviceSettings({ ...loadDeviceSettings(), llmBaseUrl: "http://127.0.0.1:1/v1", mcpServers: [] })
	browser = await chromium.launch({ headless: true })
})
afterAll(async () => {
	for (const context of contexts) await context.close()
	await browser?.close()
	if (server) {
		if ("closeAllConnections" in server) server.closeAllConnections()
		await new Promise<void>((resolve) => server.close(() => resolve()))
	}
	if (directory) rmSync(join(directory, ".."), { recursive: true, force: true })
})
async function client(user = "user-1") {
	const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } })
	contexts.push(context)
	expect((await context.request.post("/api/auth/login", { data: { userId: user, pin: "0000" } })).ok()).toBe(true)
	return { context, page: await context.newPage() }
}
async function session(context: BrowserContext, name: string) {
	const response = await context.request.post("/api/sessions", { data: { name } })
	expect(response.ok()).toBe(true)
	return (await response.json()) as SessionRow
}
async function append(context: BrowserContext, id: string, text: string) {
	expect(
		(
			await context.request.post(`/api/sessions/${id}/messages`, { data: { role: "assistant", content: text } })
		).ok(),
	).toBe(true)
}
async function unread(context: BrowserContext, id: string) {
	return ((await (await context.request.get(`/api/sessions/${id}`)).json()) as SessionRow).unread
}
async function drawer(page: Page) {
	await page.getByRole("button", { name: "Open navigation", exact: true }).click()
	await page.locator(".recents-list").waitFor()
}
async function focus(page: Page) {
	await page.bringToFront()
	await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
}
async function settle(page: Page) {
	await page.evaluate(
		() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
	)
}

it("shows unread replies in both lists, persists them, and synchronizes reads across devices", async () => {
	const a = await client(),
		b = await client(),
		other = await client("user-2")
	const chat = await session(a.context, "Cross-device unread")
	await a.page.goto("/app/overview")
	await drawer(a.page)
	await b.page.goto("/app/overview")
	await drawer(b.page)
	const row = (page: Page) => page.locator(".session-row").filter({ hasText: chat.name })
	await append(a.context, chat.id, "Fresh public response")
	await expect.poll(() => row(a.page).locator(".session-unread").count()).toBe(1)
	await expect.poll(() => row(b.page).locator(".session-unread").count()).toBe(1)
	await b.page.screenshot({ path: "/tmp/clara-unread-dot.png" })
	expect(await unread(a.context, chat.id)).toBe(true)
	expect((await other.context.request.get(`/api/sessions/${chat.id}`)).status()).toBe(404)
	await focus(a.page)
	const read = a.page.waitForResponse(
		(response) =>
			response.url().endsWith(`/api/sessions/${chat.id}/read`) && response.request().method() === "POST",
	)
	await row(a.page).locator(".session-row-main").click()
	expect((await read).ok()).toBe(true)
	await expect.poll(() => row(b.page).locator(".session-unread").count()).toBe(0)
	expect(await unread(b.context, chat.id)).toBe(false)
	await a.page.goto("/app/overview")
	await append(a.context, chat.id, "Unread after leaving the conversation")
	await b.page.reload()
	await drawer(b.page)
	await row(b.page).locator(".session-unread").waitFor()
	expect((await b.context.request.put(`/api/sessions/${chat.id}`, { data: { archived: true } })).ok()).toBe(true)
	await b.page.reload()
	await drawer(b.page)
	await b.page.getByRole("button", { name: "Archived", exact: true }).click()
	await row(b.page).locator(".session-unread").waitFor()
	await focus(b.page)
	const archivedRead = b.page.waitForResponse(
		(response) =>
			response.url().endsWith(`/api/sessions/${chat.id}/read`) && response.request().method() === "POST",
	)
	await row(b.page).locator(".session-row-main").click()
	expect((await archivedRead).ok()).toBe(true)
	await expect.poll(() => unread(b.context, chat.id)).toBe(false)
})

it("does not read streaming, offscreen, unfocused or obscured replies and rejects stale versions", async () => {
	const a = await client()
	const b = { context: a.context, page: await a.context.newPage() }
	const chat = await session(a.context, "Visibility and reply versions")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { chatStore } = await import("$lib/server/chat/file-store")
	const { saveChatState } = await import("$lib/server/chat/document")
	const { emitActivity } = await import("$lib/server/observability/activity")
	runWithUserContext("user-1", () => {
		const files = chatStore()
		for (let index = 0; index < 15; index++)
			files.appendMessage(
				chat.id,
				"assistant",
				`Older response ${index}.\n\n${"Older conversation paragraph. ".repeat(80)}`,
			)
		saveChatState(files.directory, chat.id, "read", null)
	})
	expect(await unread(a.context, chat.id)).toBe(false)
	await a.page.addInitScript((id) => localStorage.setItem("clara.activeSessionId", id), chat.id)
	await a.page.goto("/app/chat")
	await focus(a.page)
	const viewport = a.page.locator(".chat-message-scroll")
	await a.page.getByText("Older response 14.", { exact: false }).waitFor()
	await viewport.evaluate((root) => {
		root.scrollTop = 0
		root.dispatchEvent(new Event("scroll"))
	})
	await settle(a.page)
	const streaming = runWithUserContext("user-1", () =>
		chatStore().appendMessage(chat.id, "assistant", "<think>Still working</think>Partial response", {
			state: "streaming",
		}),
	)!
	emitActivity({ type: "chat.message.updated", userId: "user-1", sessionId: chat.id, messageId: streaming.id })
	expect(await unread(a.context, chat.id)).toBe(false)
	const rows = (await (await a.context.request.get(`/api/sessions/${chat.id}/messages`)).json()) as Message[]
	expect(rows.find((row) => row.id === streaming.id)).not.toHaveProperty("read_token")
	runWithUserContext("user-1", () =>
		chatStore().updateMessage(chat.id, streaming.id, (message) => {
			message.content = { version: 1, parts: [{ type: "text", text: "Completed response" }] }
			message.state = "final"
			message.finalized_at = Date.now()
		}),
	)
	await a.page.locator(`[data-read-message-id="${streaming.id}"]`).waitFor({ state: "attached" })
	await settle(a.page)
	expect(await unread(a.context, chat.id)).toBe(true)
	const old = ((await (await a.context.request.get(`/api/sessions/${chat.id}/messages`)).json()) as Message[]).find(
		(row) => row.id === streaming.id,
	)!
	// Headless Chromium keeps pages virtually focused; control focus for both phases.
	await a.page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false }))
	await b.page.goto("/app/overview")
	await focus(b.page)
	await expect.poll(() => a.page.evaluate(() => document.hasFocus())).toBe(false)
	await viewport.evaluate((root) => {
		root.scrollTop = root.scrollHeight
		root.dispatchEvent(new Event("scroll"))
	})
	await a.page.evaluate(() =>
		document.querySelector<HTMLButtonElement>('button[aria-label="Open navigation"]')!.click(),
	)
	await a.page.locator(".nav-drawer-body").waitFor()
	await a.page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true }))
	await focus(a.page)
	await settle(a.page)
	expect(await unread(a.context, chat.id)).toBe(true)
	const read = a.page.waitForResponse(
		(response) =>
			response.url().endsWith(`/api/sessions/${chat.id}/read`) && response.request().method() === "POST",
	)
	await a.page.keyboard.press("Escape")
	expect((await read).ok()).toBe(true)
	await expect.poll(() => unread(a.context, chat.id)).toBe(false)
	await drawer(a.page)
	runWithUserContext("user-1", () =>
		chatStore().updateMessage(chat.id, streaming.id, (message) => {
			message.content = { version: 1, parts: [{ type: "text", text: "Delayed public update" }] }
		}),
	)
	expect(await unread(a.context, chat.id)).toBe(true)
	const stale = await a.context.request.post(`/api/sessions/${chat.id}/read`, {
		data: { messages: [{ id: old.id, token: old.read_token }] },
	})
	expect(await stale.json()).toMatchObject({ session: { unread: true }, read: [] })
	await a.page.keyboard.press("Escape")
	await expect.poll(() => unread(a.context, chat.id)).toBe(false)
})

it("keeps older offscreen replies unread until their history page is actually viewed", async () => {
	const a = await client()
	const chat = await session(a.context, "Unread earlier history")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { chatStore } = await import("$lib/server/chat/file-store")
	runWithUserContext("user-1", () => {
		for (let index = 0; index < 12; index++)
			chatStore().appendMessage(chat.id, "assistant", `Unread short reply ${index}`)
	})
	await a.page.addInitScript((id) => localStorage.setItem("clara.activeSessionId", id), chat.id)
	await a.page.goto("/app/chat")
	await focus(a.page)
	await a.page.getByText("Unread short reply 11", { exact: true }).waitFor()
	await settle(a.page)
	expect(await unread(a.context, chat.id)).toBe(true)
	const viewport = a.page.locator(".chat-message-scroll")
	await viewport.evaluate((root) => {
		root.scrollTop = 0
		root.dispatchEvent(new Event("scroll"))
	})
	await a.page.getByRole("button", { name: "Load more", exact: true }).click()
	await viewport.evaluate((root) => {
		root.scrollTop = 0
		root.dispatchEvent(new Event("scroll"))
	})
	await settle(a.page)
	await viewport.evaluate((root) => {
		root.scrollTop = root.scrollHeight
		root.dispatchEvent(new Event("scroll"))
	})
	await expect.poll(() => unread(a.context, chat.id)).toBe(false)
	await drawer(a.page)
	await a.page.screenshot({ path: "/tmp/clara-unread-read.png" })
})
