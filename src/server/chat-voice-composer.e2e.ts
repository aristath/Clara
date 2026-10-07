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
	vi.doMock("$lib/server/audio/voice-listener", () => ({
		configureVoiceListener: () => Promise.resolve(),
		stopVoiceListener: () => Promise.resolve(),
		voiceListenerStatus: (sessionId?: string, clientId?: string) => ({
			...state,
			sessionId: sessionId ?? voiceSessionId,
			clientId: clientId ?? "fixture-client",
		}),
	}))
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
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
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
