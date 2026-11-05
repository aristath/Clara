import { startTestModelServer } from "./test-model-server"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { parseChatStreamLine, type AudioPart, type MessageContent } from "@clara/shared"

// Real tools, asset storage, persistence, streaming, authenticated delivery and browser UI.
// Speech inference, host hardware playback and the chat model are stubbed.
const hostPlayback = vi.fn(async (source: unknown, _signal?: AbortSignal) => {
	if (typeof source === "function")
		for await (const _chunk of (source as (signal: AbortSignal) => AsyncIterable<Uint8Array>)(
			new AbortController().signal,
		)) {
			/* consume live stream */
		}
})
const wav = Buffer.alloc(48044)
wav.write("RIFF", 0)
wav.writeUInt32LE(wav.length - 8, 4)
wav.write("WAVEfmt ", 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(24000, 24)
wav.writeUInt32LE(48000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write("data", 36)
wav.writeUInt32LE(48000, 40)
for (let index = 0; index < 24000; index++) {
	wav.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 440 * index) / 24000)), 44 + index * 2)
}
const levelListeners = new Set<(level: { peak: number; available: boolean }) => void>()
const inputLevelListeners = new Set<(level: { peak: number; available: boolean }) => void>()
let modelServer: Awaited<ReturnType<typeof startTestModelServer>>
let claraDir: string
let server: ServerType
let browser: Browser
let context: BrowserContext
let baseURL: string
let cookie = ""
let turn = 0
let releaseFinal: (() => void) | undefined

function finishModelTurn() {
	releaseFinal?.()
}

async function api(path: string, init?: RequestInit) {
	return fetch(`${baseURL}${path}`, {
		...init,
		headers: { cookie, "content-type": "application/json", ...init?.headers },
	})
}
async function waitFor(predicate: () => boolean | Promise<boolean>) {
	const deadline = Date.now() + 15_000
	while (Date.now() < deadline) {
		if (await predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
	throw new Error("Timed out waiting for audio attachment")
}
interface Row {
	id: number
	role: string
	content: MessageContent
}
async function rows(sessionId: string): Promise<Row[]> {
	return (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as Row[]
}
function audios(row: Row): AudioPart[] {
	return row.content.parts.filter((part): part is AudioPart => part.type === "audio")
}
async function start() {
	turn = 0
	releaseFinal = undefined
	const session = await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "audio-e2e" }) })
	const { id: sessionId } = (await session.json()) as { id: string }
	const response = await api("/api/chat", {
		method: "POST",
		body: JSON.stringify({
			sessionId,
			messages: [{ role: "user", content: { version: 1, parts: [{ type: "text", text: "Say hello." }] } }],
		}),
	})
	expect(response.ok).toBe(true)
	await waitFor(() => Boolean(releaseFinal))
	const assistantId = (await rows(sessionId)).find((row) => audios(row).length > 0)!.id
	return { response, sessionId, assistantId }
}

beforeAll(async () => {
	modelServer = await startTestModelServer()
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-audio-e2e-")), ".clara")
	mkdirSync(claraDir, { recursive: true })
	mkdirSync(join(claraDir, "tasks"))
	writeFileSync(join(claraDir, "reference.wav"), wav)
	vi.resetModules()
	vi.doMock("$lib/server/integrations/input-meter", () => ({
		subscribeInputMeter: (_user: string, listener: (level: { peak: number; available: boolean }) => void) => {
			inputLevelListeners.add(listener)
			listener({ peak: 0, available: false })
			return () => inputLevelListeners.delete(listener)
		},
	}))
	vi.doMock("$lib/server/integrations/playback-meter", () => ({
		subscribePlaybackMeter: (_user: string, listener: (level: { peak: number; available: boolean }) => void) => {
			levelListeners.add(listener)
			listener({ peak: 0, available: true })
			return () => levelListeners.delete(listener)
		},
	}))
	vi.doMock("$lib/server/integrations/audio-output", () => ({
		applySpeechVolume: vi.fn().mockResolvedValue(undefined),
		playAudioAsset: hostPlayback,
		playSpeechAudio: async (...args: Parameters<typeof hostPlayback>) => {
			await hostPlayback(...args)
			return { device: "cpu", sample_rate: 24000 }
		},
		stopAudioPlayback: vi.fn(),
		testAudioOutput: vi.fn(() => Promise.resolve()),
		audioOutputs: () =>
			Promise.resolve({
				outputs: [
					{ id: "jabra-stable", label: "Jabra", available: true, isDefault: true },
					{ id: "plantronics-stable", label: "Plantronics", available: true, isDefault: false },
				],
			}),
	}))
	vi.doMock("$lib/server/integrations/audio-input", async (original) => ({
		...(await original<Record<string, unknown>>()),
		audioInputs: () =>
			Promise.resolve({
				inputs: [
					{ id: "jabra-mic", label: "Jabra microphone", available: true, muted: false, isDefault: true },
					{
						id: "plantronics-mic",
						label: "Plantronics microphone",
						available: true,
						muted: false,
						isDefault: false,
					},
					{ id: "usb-mic", label: "USB microphone", available: true, muted: false, isDefault: false },
				],
			}),
	}))
	vi.doMock("$lib/server/audio/voice-listener", () => ({
		configureVoiceListener: () => Promise.resolve(),
		stopVoiceListener: () => Promise.resolve(),
		voiceListenerStatus: () => ({ phase: "disabled", partial: "", error: "", assetId: "", owned: true }),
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
	vi.doMock("$lib/server/integrations/tts", () => ({
		prepareSpeech: (input: unknown) => Promise.resolve({ ...(input as object), seed: 7 }),
		speechAudio: async function* () {
			for (let i = 44; i < wav.length; i += 8192) yield await Promise.resolve(wav.subarray(i, i + 8192))
			return { device: "cpu", sample_rate: 24000, finish_reason: "stop" }
		},
		speechVoices: () => Promise.resolve({ emotions: ["amusement"] }),
	}))
	vi.doMock("$lib/server/llm/loop-protected-chat", () => ({
		createLoopProtectedChatCompletion: () => ({}),
		streamLoopProtectedChatCompletion: (_client: unknown, _request: unknown, options: { signal: AbortSignal }) => {
			const current = ++turn
			const finalTurn = 3
			return {
				async *[Symbol.asyncIterator]() {
					if (current < finalTurn) {
						const calls =
							current === 1
								? [{ name: "tools_list", args: { group: "voice" } }]
								: [
										{
											name: "generate_speech",
											args: {
												text: "Hello from Clara.",
												filename: "generated.json",
											},
										},
									].slice(current - 2, current - 1)
						yield {
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: calls.map((call, index) => ({
											index,
											id: `call-${current}-${index}`,
											type: "function",
											function: { name: call.name, arguments: JSON.stringify(call.args) },
										})),
									},
								},
							],
						}
					} else {
						if (current === finalTurn) {
							await new Promise<void>((resolve, reject) => {
								releaseFinal = resolve
								if (options.signal.aborted) reject(new DOMException("Cancelled", "AbortError"))
								else
									options.signal.addEventListener(
										"abort",
										() => reject(new DOMException("Cancelled", "AbortError")),
										{
											once: true,
										},
									)
							})
						}
						yield { choices: [{ index: 0, delta: { content: "Done." } }] }
					}
				},
			}
		},
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true, args: ["--mute-audio", "--disable-audio-output"] })
	context = await browser.newContext({ baseURL })
	const login = await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	cookie = (await context.cookies()).map((item) => `${item.name}=${item.value}`).join("; ")
	expect(
		(
			await api("/api/settings/device", {
				method: "POST",
				body: JSON.stringify({
					contextSize: 262144,
					defaultModel: "e2e-model",
					llmBaseUrl: modelServer.baseUrl,
					memoryContext: { enabled: false },
					llmApiKey: "e2e-key",
					mcpServers: [],
				}),
			})
		).ok,
	).toBe(true)
	expect(
		(
			await api("/api/settings/user-preferences", {
				method: "POST",
				body: JSON.stringify({ workspace: claraDir }),
			})
		).ok,
	).toBe(true)
})

afterAll(async () => {
	const { stopChatMessageQueue } = await import("$lib/server/chat/message-queue")
	stopChatMessageQueue()
	finishModelTurn()
	await (await import("$lib/server/tools/jobs/service")).stopToolJobs()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await modelServer?.close()
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/integrations/tts")
	vi.doUnmock("$lib/server/integrations/audio-output")
	vi.doUnmock("$lib/server/integrations/playback-meter")
	vi.doUnmock("$lib/server/integrations/input-meter")
	vi.doUnmock("$lib/server/audio/voice-listener")
	vi.doUnmock("$lib/server/llm/loop-protected-chat")
})

describe("automatic audio attachments", () => {
	it("stacks independent input and output LEDs vertically, scales with the textbox and clears on silence", async () => {
		expect((await fetch(`${baseURL}/api/audio/level`)).status).toBe(401)
		expect((await fetch(`${baseURL}/api/audio/input-level`)).status).toBe(401)
		const page = await context.newPage()
		await page.goto("/app/chat")
		const meter = page.getByRole("meter", { name: "Clara playback level" })
		await meter.waitFor()
		const input = page.getByRole("meter", { name: "Clara microphone level" })
		await input.waitFor()
		await waitFor(async () => (await input.getAttribute("title")) === "Microphone inactive")
		await waitFor(() => levelListeners.size > 0)
		expect(await meter.getAttribute("aria-valuetext")).toBe("Silent")
		expect(await meter.locator('.audio-level-led[data-lit="true"]').count()).toBe(0)
		for (const listener of levelListeners) listener({ peak: 0.95, available: true })
		await waitFor(async () => (await meter.locator('.audio-level-led[data-lit="true"]').count()) === 10)
		expect(await meter.locator('.audio-level-led[data-color="red"][data-lit="true"]').count()).toBe(2)
		expect(await input.locator('[data-lit="true"]').count()).toBe(0)
		const feed = setInterval(() => {
			for (const listener of inputLevelListeners) listener({ peak: 0.25, available: true })
		}, 40)
		try {
			await waitFor(async () => Number(await input.getAttribute("aria-valuenow")) === -12)
			expect(await input.locator('[data-color="red"][data-lit="true"]').count()).toBe(0)
			async function meterPosition(direction: "input" | "output") {
				return page.locator(".composer-row").evaluate((row, direction) => {
					const meter = row.querySelector(`[role="meter"][data-direction="${direction}"]`)!
					const button = row.querySelector('[aria-label="Add attachment"]')!
					const leds = Array.from(meter.querySelectorAll("span"), (led) => led.getBoundingClientRect())
					return {
						before: Boolean(meter.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING),
						left: meter.getBoundingClientRect().right <= button.getBoundingClientRect().left,
						fillsHeight:
							Math.abs(
								meter.getBoundingClientRect().height -
									meter.parentElement!.getBoundingClientRect().height,
							) < 1,
						tenthHeight:
							Math.abs(
								leds[0].height /
									meter.querySelector(".audio-level-leds")!.getBoundingClientRect().height -
									0.1,
							) < 0.01,
						vertical: leds.every(
							(led, index) =>
								led.left === leds[0].left && (index === 0 || led.bottom <= leds[index - 1].top),
						),
						greenBelowRed:
							meter.querySelector('[data-color="green"]')!.getBoundingClientRect().top >
							meter.querySelector('[data-color="red"]')!.getBoundingClientRect().bottom,
					}
				}, direction)
			}
			expect(await meterPosition("output")).toEqual({
				before: true,
				left: true,
				fillsHeight: true,
				tenthHeight: true,
				vertical: true,
				greenBelowRed: true,
			})
			expect(await meterPosition("input")).toEqual({
				before: true,
				left: true,
				fillsHeight: true,
				tenthHeight: true,
				vertical: true,
				greenBelowRed: true,
			})
			await page.screenshot({ path: "/tmp/clara-playback-meter-desktop.png", fullPage: true })
			await page.setViewportSize({ width: 360, height: 800 })
			expect(await meterPosition("output")).toEqual({
				before: true,
				left: true,
				fillsHeight: true,
				tenthHeight: true,
				vertical: true,
				greenBelowRed: true,
			})
			expect(await meterPosition("input")).toEqual({
				before: true,
				left: true,
				fillsHeight: true,
				tenthHeight: true,
				vertical: true,
				greenBelowRed: true,
			})
			await page.screenshot({ path: "/tmp/clara-playback-meter-mobile.png", fullPage: true })
			const originalHeight = await input.evaluate((element) => element.getBoundingClientRect().height)
			await page.getByLabel("Message", { exact: true }).fill("First line\nSecond line\nThird line\nFourth line")
			await waitFor(
				async () =>
					(await input.evaluate((element) => element.getBoundingClientRect().height)) > originalHeight * 1.5,
			)
			for (const direction of ["input", "output"] as const) {
				expect(await meterPosition(direction)).toEqual({
					before: true,
					left: true,
					fillsHeight: true,
					tenthHeight: true,
					vertical: true,
					greenBelowRed: true,
				})
			}
			await page.getByLabel("Message", { exact: true }).fill("")
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
			for (const listener of levelListeners) listener({ peak: 0, available: true })
			await waitFor(async () => (await meter.getAttribute("aria-valuetext")) === "Silent")
			expect(Number(await input.getAttribute("aria-valuenow"))).toBe(-12)
			clearInterval(feed)
			for (const listener of inputLevelListeners) listener({ peak: 0, available: false })
			await waitFor(async () => (await input.getAttribute("aria-valuetext")) === "Silent")
			expect(await input.getAttribute("title")).toBe("Microphone inactive")
		} finally {
			clearInterval(feed)
			for (const listener of inputLevelListeners) listener({ peak: 0, available: false })
			await page.close()
		}
		await waitFor(() => levelListeners.size === 0)
	})

	it("saves hardware preferences and per-chat listening modes without a TTS toggle", async () => {
		const selected = (await (
			await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "Spoken commands" }) })
		).json()) as { id: string }
		const page = await context.newPage()
		await page.goto("/app/settings")
		const output = page.getByRole("checkbox", { name: "Jabra", exact: true })
		await output.check()
		await page.getByRole("checkbox", { name: "Plantronics", exact: true }).check()
		await page.getByRole("checkbox", { name: "Jabra microphone", exact: true }).check()
		await page.getByRole("checkbox", { name: "Plantronics microphone", exact: true }).check()
		expect(await page.getByRole("checkbox", { name: "USB microphone", exact: true }).isDisabled()).toBe(true)
		const autoplay = page.getByRole("checkbox", { name: "Automatically play generated speech" })
		expect(await autoplay.isChecked()).toBe(true)
		await autoplay.uncheck()
		expect(await page.getByRole("textbox", { name: "Wake phrase", exact: true }).inputValue()).toBe("Clara")
		expect(await page.getByRole("checkbox", { name: "Listen for wake word", exact: true }).count()).toBe(0)
		await Promise.all([
			page.waitForResponse(
				(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
			),
			page.getByRole("button", { name: "Save", exact: true }).click(),
		])
		const saved = (await (await api("/api/settings")).json()) as {
			audioOutputDevices: string[]
			audioAutoPlay: boolean
			wakeWord: { enabled: boolean }
		}
		expect(saved).toMatchObject({
			audioOutputDevices: ["jabra-stable", "plantronics-stable"],
			audioInputDevices: ["jabra-mic", "plantronics-mic"],
			audioAutoPlay: false,
			wakeWord: { enabled: false },
		})
		await page.reload()
		await output.waitFor({ state: "visible" })
		expect(await output.isChecked()).toBe(true)
		expect(await page.getByRole("checkbox", { name: "Plantronics", exact: true }).isChecked()).toBe(true)
		expect(await page.getByRole("checkbox", { name: "Plantronics microphone", exact: true }).isChecked()).toBe(true)
		expect(await autoplay.isChecked()).toBe(false)
		await autoplay.check()
		await Promise.all([
			page.waitForResponse(
				(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
			),
			page.getByRole("button", { name: "Save", exact: true }).click(),
		])
		await page.evaluate((id) => localStorage.setItem("clara.activeSessionId", id), selected.id)
		await page.goto("/app/chat")
		async function openChatSettings() {
			await page.getByRole("button", { name: "Chat options", exact: true }).click()
			await page.getByText("Chat settings", { exact: true }).click()
		}
		await openChatSettings()
		expect(await page.getByRole("checkbox", { name: "Use TTS on this chat", exact: true }).count()).toBe(0)
		const listening = page.getByRole("combobox", { name: "Wake word", exact: true })
		for (const [label, mode] of [
			["Enabled", "wake"],
			["Always-on", "always-on"],
			["Disabled", "disabled"],
		]) {
			await listening.click()
			const [response] = await Promise.all([
				page.waitForResponse(
					(response) =>
						response.url().endsWith(`/api/sessions/${selected.id}`) &&
						response.request().method() === "PUT",
				),
				page.getByRole("option", { name: label, exact: true }).click(),
			])
			expect(await response.json()).toMatchObject({ listening_mode: mode })
		}
		const { focusedVoiceTarget } = await import("$lib/server/audio/voice-focus")
		await listening.click()
		await Promise.all([
			page.waitForResponse(
				(response) =>
					response.url().endsWith(`/api/sessions/${selected.id}`) && response.request().method() === "PUT",
			),
			page.getByRole("option", { name: "Always-on", exact: true }).click(),
		])
		await waitFor(() => focusedVoiceTarget()?.sessionId === selected.id)
		await page.goto("/app/settings")
		await waitFor(() => focusedVoiceTarget() === null)
		await page.goto("/app/chat")
		await openChatSettings()
		await waitFor(() => focusedVoiceTarget()?.mode === "always-on")
		await listening.click()
		await Promise.all([
			page.waitForResponse(
				(response) =>
					response.url().endsWith(`/api/sessions/${selected.id}`) && response.request().method() === "PUT",
			),
			page.getByRole("option", { name: "Disabled", exact: true }).click(),
		])
		await page.reload()
		await openChatSettings()
		expect(await page.getByRole("checkbox", { name: "Use TTS on this chat", exact: true }).count()).toBe(0)
		expect(await listening.inputValue()).toBe("Disabled")
		await page.close()
	})

	it("attaches playable speech before final prose and retains it after reload", async () => {
		hostPlayback.mockClear()
		turn = 0
		releaseFinal = undefined
		const page = await context.newPage()
		await page.goto("/app/chat")
		await page.getByLabel("Message").fill("Say hello.")
		const [response] = await Promise.all([
			page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/chat/queue")),
			page.getByRole("button", { name: "Send" }).click(),
		])
		expect(response.ok()).toBe(true)
		const {
			message: { sessionId },
		} = (await response.json()) as { message: { sessionId: string } }
		await waitFor(() => Boolean(releaseFinal))
		const stored = (await rows(sessionId)).find((r) => audios(r).length > 0)!
		expect(audios(stored), JSON.stringify(stored)).toHaveLength(1)
		expect(audios(stored)[0].transcript).toBe("Hello from Clara.")
		expect(hostPlayback).toHaveBeenCalledTimes(1)
		expect(hostPlayback.mock.calls[0][0]).toMatchObject({
			input: "Hello from Clara.",
			mode: "custom",
			language: "English",
		})
		const play = page.getByRole("button", { name: "Play on this device", exact: true })
		await play.waitFor({ state: "visible" })
		const controls = page.locator(".speech-controls")
		const viewport = page.viewportSize()!
		for (const width of [viewport.width, 360]) {
			await page.setViewportSize({ width, height: viewport.height })
			const layout = await controls.evaluate((element) => {
				const row = element.getBoundingClientRect()
				const buttons = [...element.querySelectorAll("button")].map((button) => button.getBoundingClientRect())
				return {
					text: element.textContent?.trim(),
					height: row.height,
					inside: buttons.every((button) => button.left >= 0 && button.right <= window.innerWidth),
					oneLine: buttons.every((button) => Math.abs(button.top - row.top) < 1),
				}
			})
			expect(layout).toMatchObject({ text: "", inside: true, oneLine: true })
			expect(layout.height).toBeLessThanOrEqual(36)
			await controls.screenshot({ path: `/tmp/clara-speech-compact-${width}.png` })
		}
		await page.setViewportSize(viewport)
		const volume = page.getByRole("slider", { name: "Speech volume", exact: true })
		await volume.press("Home")
		expect(await volume.getAttribute("aria-valuenow")).toBe("0")
		await volume.press("End")
		expect(await volume.getAttribute("aria-valuenow")).toBe("1")
		// Rendering/preloading a descriptor does not invoke inference.
		let regenerations = 0
		page.on("request", (request) => {
			if (request.method() === "POST" && request.url().includes("/api/audio/speech/")) regenerations++
		})
		expect(regenerations).toBe(0)
		await play.click()
		const meter = page.getByRole("meter", { name: "Clara playback level" })
		await waitFor(async () => Number(await meter.getAttribute("aria-valuenow")) > -12)
		await page.getByRole("button", { name: "Stop on this device", exact: true }).click()
		await waitFor(async () => (await meter.getAttribute("aria-valuetext")) === "Silent")
		expect(regenerations).toBe(1)
		const speech = audios(stored)[0]
		expect(speech.speech).toMatchObject({
			mode: "custom",
			language: "English",
		})
		expect((await api(`/api/assets/${speech.assetId}`)).status).toBe(404)
		expect(await page.getByRole("link", { name: "Download speech recipe" }).count()).toBe(0)
		// Deleting a separate media copy cannot remove the message's replay data.
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { saveAssetBuffer } = await import("$lib/server/chat/assets")
		await runWithUserContext("user-1", () =>
			saveAssetBuffer(Buffer.from(JSON.stringify({ text: speech.transcript, ...speech.speech })), {
				id: speech.assetId,
				filename: "copy.json",
				mimeType: "audio/vnd.clara.speech+json",
			}),
		)
		expect((await api(`/api/media/${speech.assetId}`, { method: "DELETE" })).ok).toBe(true)
		const other = await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "Other chat" }) })
		const otherId = ((await other.json()) as { id: string }).id
		expect(
			(
				await api(`/api/audio/speech/${speech.assetId}`, {
					method: "POST",
					body: JSON.stringify({ sessionId: otherId }),
				})
			).status,
		).toBe(404)
		expect(
			(
				await fetch(`${baseURL}/api/audio/speech/${speech.assetId}`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId }),
				})
			).status,
		).toBe(401)

		await page.getByRole("button", { name: "Show transcript", exact: true }).click()
		await page.getByText("Hello from Clara.", { exact: true }).waitFor({ state: "visible" })
		await page.getByRole("button", { name: "Hide transcript", exact: true }).click()
		expect(
			await page.getByRole("button", { name: "Show transcript", exact: true }).getAttribute("aria-expanded"),
		).toBe("false")
		finishModelTurn()
		await waitFor(async () => JSON.stringify(await rows(sessionId)).includes("Done."))
		await page.reload()
		await page.getByRole("button", { name: "Play on this device", exact: true }).waitFor({ state: "visible" })
		await page.getByRole("button", { name: "Play on this device", exact: true }).click()
		await waitFor(() => regenerations === 2)
		await page.getByRole("button", { name: "Stop on this device", exact: true }).click()
		expect(hostPlayback).toHaveBeenCalledTimes(1)
		await page.getByRole("button", { name: "Play on Clara", exact: true }).click()
		await waitFor(() => hostPlayback.mock.calls.length === 2)
		await page.close()
	})

	it("retains a completed audio when the later model turn is cancelled and replayed", async () => {
		const { response, sessionId, assistantId } = await start()
		const before = (await rows(sessionId)).find((row) => row.id === assistantId)!
		expect(audios(before)).toHaveLength(1)
		expect((await api(`/api/chat?sessionId=${sessionId}`, { method: "DELETE" })).status).toBe(204)
		const body = await response.text()
		const audioEvent = body
			.split("\n")
			.filter(Boolean)
			.map(parseChatStreamLine)
			.find((event) => event?.type === "audio")
		if (audioEvent?.type !== "audio") throw new Error("Audio missing from stream")
		expect(audioEvent.assetId).toBe(audios(before)[0].assetId)
		const replay = await api(`/api/chat?sessionId=${sessionId}&runId=${response.headers.get("X-Chat-Run-Id")}`, {})
		expect(await replay.text()).toContain(audioEvent.assetId)
		expect(audios((await rows(sessionId)).find((row) => row.id === assistantId)!)).toEqual(audios(before))
	})

	it("keeps audio ownership on the original row when steering splits the reply", async () => {
		const { response, sessionId, assistantId } = await start()
		expect(
			(
				await api("/api/chat/steer", {
					method: "POST",
					body: JSON.stringify({
						sessionId,
						content: { version: 1, parts: [{ type: "text", text: "Continue differently." }] },
					}),
				})
			).status,
		).toBe(202)
		finishModelTurn()
		const events = (await response.text()).split("\n").filter(Boolean).map(parseChatStreamLine)
		const steer = events.find((event) => event?.type === "steer" && event.deliveredIds.length > 0)
		if (steer?.type !== "steer") throw new Error("Steer missing from stream")
		const messages = await rows(sessionId)
		expect(audios(messages.find((row) => row.id === assistantId)!)).toHaveLength(1)
		expect(audios(messages.find((row) => row.id === steer.assistantMessageId)!)).toHaveLength(0)
	})
})
