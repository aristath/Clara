import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

// Real authenticated HTTP, built React UI and persisted chat messages. Recognition hardware/inference are stubbed.
let voiceSessionId = ""
let state = {
	phase: "listening",
	partial: "",
	error: "",
	owned: true,
	mode: "wake",
	utteranceId: "utterance",
	wakeDetected: false,
}
let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-voice-"))
	mkdirSync(join(claraDir, "tasks"), { recursive: true })

	vi.resetModules()
	vi.doMock("$lib/server/audio/voice-listener", async () => {
		const { focusedVoiceChat } = await import("$lib/server/audio/voice-focus")
		return {
			configureVoiceListener: () => Promise.resolve(),
			stopVoiceListener: () => Promise.resolve(),
			voiceListenerStatus: (sessionId?: string, clientId?: string) => ({
				...state,
				...(focusedVoiceChat()?.paused ? { phase: "paused", partial: "", wakeDetected: false } : {}),
				sessionId: sessionId ?? voiceSessionId,
				clientId: clientId ?? "fixture-client",
			}),
		}
	})
	vi.doMock("$lib/server/chat/runner", async (original) => ({
		...(await original<Record<string, unknown>>()),
		startPersistentChatRun: vi.fn(() => ({ completion: Promise.resolve() })),
		hasRunningChatRun: () => false,
		getSteerableChatRun: () => undefined,
	}))
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: claraDir + "/playbooks",
	}))

	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("@hono/node-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	// Authenticate via the real login endpoint (default user "user-1", default PIN "0000").
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	const created = await context.request.post(`${baseURL}/api/sessions`, {
		data: { name: "Voice composer regression" },
	})
	voiceSessionId = ((await created.json()) as { id: string }).id
	const mode = await context.request.put(`${baseURL}/api/sessions/${voiceSessionId}`, {
		data: { listening_mode: "wake" },
	})
	expect(mode.ok()).toBe(true)
	page = await context.newPage()

	// Reproduce the plain-HTTP LAN runtime: a non-secure context exposes no crypto.randomUUID.
	await page.addInitScript(() => {
		try {
			Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
		} catch {
			/* some engines disallow the override; the production guard must not rely on it anyway */
		}
	})
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/audio/voice-listener")
	vi.doUnmock("$lib/server/chat/runner")
})

it("persists the topbar advanced-tools toggle per chat and starts new chats with it off", async () => {
	await page.setViewportSize({ width: 360, height: 844 })
	await page.goto(`${baseURL}/app/chat`)
	const topbar = page.locator(".app-topbar")
	const enable = topbar.getByRole("button", { name: "Enable advanced tools", exact: true })
	await enable.waitFor()
	expect(await enable.getAttribute("aria-pressed")).toBe("false")
	await enable.click()
	const disable = topbar.getByRole("button", { name: "Disable advanced tools", exact: true })
	await disable.waitFor()
	expect(await disable.getAttribute("aria-pressed")).toBe("true")
	expect(await (await context.request.get(`/api/sessions/${voiceSessionId}`)).json()).toMatchObject({
		advanced_tools_enabled: true,
	})
	await page.reload()
	await disable.waitFor()
	await topbar.getByRole("button", { name: "New chat", exact: true }).click()
	await enable.waitFor()
	expect(await enable.getAttribute("aria-pressed")).toBe("false")
	await page.getByRole("button", { name: "Open navigation", exact: true }).click()
	await page.locator(".session-row-main").filter({ hasText: "Voice composer regression" }).click()
	await disable.waitFor()
	await disable.click()
	await enable.waitFor()
	expect(await (await context.request.get(`/api/sessions/${voiceSessionId}`)).json()).toMatchObject({
		advanced_tools_enabled: false,
	})
})

it("shows wake detection and live text inside the composer, preserves drafts, and persists only final text", async () => {
	await page.setViewportSize({ width: 360, height: 844 })
	await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
	const composer = page.getByLabel("Message", { exact: true })
	await composer.waitFor({ state: "visible" })
	await composer.fill("Keep my typed draft")
	await page.getByRole("status").filter({ hasText: "Listening for wake word" }).waitFor()
	state = { ...state, phase: "recording", wakeDetected: true, partial: "Open the" }
	const preview = page.getByLabel("Live voice transcript")
	await page.getByRole("status").filter({ hasText: "Wake word detected" }).waitFor()
	await preview.filter({ hasText: "Open the" }).waitFor()
	state = { ...state, partial: "Open my calendar" }
	await preview.filter({ hasText: "Open my calendar" }).waitFor()
	expect(await composer.inputValue()).toBe("Keep my typed draft")
	const geometry = await preview.evaluate((el) => {
		const outer = el.closest(".composer-row")!.getBoundingClientRect()
		const text = el.getBoundingClientRect()
		return {
			inside:
				text.left >= outer.left &&
				text.right <= outer.right &&
				text.top >= outer.top &&
				text.bottom <= outer.bottom,
			right: outer.right,
			width: window.innerWidth,
		}
	})
	expect(geometry.inside).toBe(true)
	expect(geometry.right).toBeLessThanOrEqual(geometry.width)
	const { dispatchPipeRpc } = await import("$lib/server/edge/rpc")
	expect(
		await dispatchPipeRpc("user-1", "audio.voiceStatus", { sessionId: voiceSessionId, clientId: "phone-client" }),
	).toMatchObject({
		ok: true,
		result: { phase: "recording", partial: "Open my calendar", clientId: "phone-client", wakeDetected: true },
	})
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { submitVoiceCommand } = await import("$lib/server/audio/voice-command")
	runWithUserContext("user-1", () => submitVoiceCommand(voiceSessionId, "Open my calendar"))
	const history = await context.request.get(`${baseURL}/api/sessions/${voiceSessionId}/messages`)
	const messages = (await history.json()) as { role: string; content: { parts: unknown[] } }[]
	expect(messages.filter((row) => row.role === "user").map((row) => row.content.parts)).toEqual([
		[{ type: "text", text: "Open my calendar", source: "speech" }],
	])
	state = { ...state, phase: "listening", partial: "", wakeDetected: false }
	await preview.waitFor({ state: "hidden" })
	expect(await composer.inputValue()).toBe("Keep my typed draft")
	await page.reload()
	await composer.waitFor({ state: "visible" })
	await page.getByText("Open my calendar", { exact: true }).first().waitFor({ state: "visible" })
	expect(await page.locator("audio").count()).toBe(0)
})

it("clicks the microphone label to pause and resume without changing the listening mode or typed draft", async () => {
	state = { ...state, phase: "listening", partial: "", wakeDetected: false }
	await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
	const composer = page.getByLabel("Message", { exact: true })
	await composer.fill("Do not send this draft")
	await page.getByRole("button", { name: "Pause listening", exact: true }).click()
	await page.getByRole("status").filter({ hasText: "Listening paused" }).waitFor()
	// A heartbeat must not resume a manually paused microphone.
	await page.waitForTimeout(5500)
	expect(await page.getByRole("status").filter({ hasText: "Listening paused" }).count()).toBe(1)
	const saved = await context.request.get(`${baseURL}/api/sessions/${voiceSessionId}`)
	const savedSession = (await saved.json()) as { listening_mode: string }
	expect(savedSession.listening_mode).toBe("wake")
	const { dispatchPipeRpc } = await import("$lib/server/edge/rpc")
	const { focusedVoiceChat } = await import("$lib/server/audio/voice-focus")
	const selected = focusedVoiceChat()!
	expect(
		await dispatchPipeRpc("user-1", "audio.voiceFocus", {
			sessionId: voiceSessionId,
			clientId: "other-client",
			sequence: 1,
			paused: false,
		}),
	).toMatchObject({ ok: true, result: { accepted: false } })
	expect(focusedVoiceChat()).toMatchObject({ clientId: selected.clientId, paused: true })
	expect(await composer.inputValue()).toBe("Do not send this draft")
	await page.reload()
	await page.getByRole("button", { name: "Resume listening", exact: true }).waitFor()
	await page.getByRole("status").filter({ hasText: "Listening paused" }).waitFor()
	expect(focusedVoiceChat()?.paused).toBe(true)
	await composer.fill("Do not send this draft")
	await page.getByRole("button", { name: "Resume listening", exact: true }).click()
	await page.getByRole("status").filter({ hasText: "Listening for wake word" }).waitFor()
	expect(await composer.inputValue()).toBe("Do not send this draft")
	expect(focusedVoiceChat()?.paused).toBe(false)
	await page.reload()
	await page.getByRole("button", { name: "Pause listening", exact: true }).waitFor()
	expect(focusedVoiceChat()?.paused).toBe(false)
})

it("selects one listening chat from the top bar and keeps it assigned while browsing and refreshing", async () => {
	const { focusedVoiceTarget } = await import("$lib/server/audio/voice-focus")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { createChatSession, updateChatSession, getPublicChatSession } = await import("$lib/server/chat/sessions")
	const otherUsersChat = runWithUserContext("other-user", () => {
		const chat = createChatSession("Other user's listening chat")
		updateChatSession(chat.id, { listening_mode: "always-on" })
		return chat.id
	})
	const selectedMic = page.locator(".app-topbar").getByRole("button", { name: "Disable listening on this chat" })
	await selectedMic.waitFor()
	expect(await selectedMic.getAttribute("aria-pressed")).toBe("true")
	const createdResponse = page.waitForResponse(
		(r) => r.url().endsWith("/api/sessions") && r.request().method() === "POST",
	)
	await page.locator(".app-topbar").getByRole("button", { name: "New chat", exact: true }).click()
	const second = (await (await createdResponse).json()) as { id: string }
	const enableMic = page.locator(".app-topbar").getByRole("button", { name: "Enable listening on this chat" })
	await enableMic.waitFor()
	// Merely browsing another chat must not retarget the microphone.
	expect(focusedVoiceTarget()?.sessionId).toBe(voiceSessionId)
	await enableMic.click()
	await selectedMic.waitFor()
	expect(runWithUserContext("other-user", () => getPublicChatSession(otherUsersChat))).toMatchObject({
		listening_mode: "always-on",
	})
	await expect.poll(() => focusedVoiceTarget()?.sessionId).toBe(second.id)
	const firstSaved = await context.request.get(`${baseURL}/api/sessions/${voiceSessionId}`)
	expect(await firstSaved.json()).toMatchObject({ listening_mode: "disabled" })
	const secondSaved = await context.request.get(`${baseURL}/api/sessions/${second.id}`)
	expect(await secondSaved.json()).toMatchObject({ listening_mode: "wake" })
	await page.getByRole("button", { name: "Open navigation", exact: true }).click()
	await page.locator(".session-row-main").filter({ hasText: "Voice composer regression" }).click()
	await enableMic.waitFor()
	expect(focusedVoiceTarget()?.sessionId).toBe(second.id)
	await page.reload()
	await enableMic.waitFor()
	await expect.poll(() => focusedVoiceTarget()?.sessionId).toBe(second.id)
	// Explicit selection switches back and disables the previously assigned chat.
	await enableMic.click()
	await selectedMic.waitFor()
	await expect.poll(() => focusedVoiceTarget()?.sessionId).toBe(voiceSessionId)
	expect(await (await context.request.get(`${baseURL}/api/sessions/${second.id}`)).json()).toMatchObject({
		listening_mode: "disabled",
	})
	await selectedMic.click()
	await enableMic.waitFor()
	await expect.poll(() => focusedVoiceTarget()).toBeNull()
	expect(await enableMic.getAttribute("aria-pressed")).toBe("false")
})

it("resolves multiple old listening preferences into one selected chat on the first focus claim", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { createChatSession, getPublicChatSession } = await import("$lib/server/chat/sessions")
	const { chatStore } = await import("$lib/server/chat/file-store")
	const { focusedVoiceTarget } = await import("$lib/server/audio/voice-focus")
	const other = runWithUserContext("user-1", () => {
		const chat = createChatSession("Legacy listening chat")
		chatStore().update(chat.id, (c) => {
			c.metadata.meta.listening_mode = "wake"
			c.metadata.updated_at = Date.now() - 1
		})
		chatStore().update(voiceSessionId, (c) => {
			c.metadata.meta.listening_mode = "always-on"
			c.metadata.updated_at = Date.now()
		})
		return chat.id
	})
	await page.reload()
	await page.locator(".app-topbar").getByRole("button", { name: "Disable listening on this chat" }).waitFor()
	await expect.poll(() => focusedVoiceTarget()?.sessionId).toBe(voiceSessionId)
	expect(runWithUserContext("user-1", () => getPublicChatSession(other))).toMatchObject({
		listening_mode: "disabled",
	})
	await page.locator(".app-topbar").getByRole("button", { name: "Disable listening on this chat" }).click()
	await page.locator(".app-topbar").getByRole("button", { name: "Enable listening on this chat" }).waitFor()
	await expect.poll(() => focusedVoiceTarget()).toBeNull()
})
