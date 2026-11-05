import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page
const breathingStart = vi.fn()

beforeAll(async () => {
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-e2e-mcp-settings-")), ".clara")
	mkdirSync(claraDir, { recursive: true })
	mkdirSync(join(claraDir, "tasks"), { recursive: true })

	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: claraDir + "/playbooks",
	}))
	vi.doMock("$lib/server/integrations/mcp-pool", async (importOriginal) => ({
		...(await importOriginal<typeof import("$lib/server/integrations/mcp-pool")>()),
		reconcileMcpPool: vi.fn(),
	}))
	vi.doMock("$lib/server/integrations/breathing-output", async (importOriginal) => ({
		...(await importOriginal<typeof import("$lib/server/integrations/breathing-output")>()),
		startBreathing: breathingStart,
	}))

	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	const { saveDeviceSettings } = await import("$lib/server/core/settings-test-support")
	await saveDeviceSettings({
		llmBaseUrl: "http://127.0.0.1:8080/v1",
		llmApiKey: "local",
		defaultModel: "default",
		activityHeartbeatMs: 1500,
		mcpServers: [
			{
				name: "searxng",
				title: "Search",
				description: "Search the public web",
				transport: "http",
				url: "http://127.0.0.1:18000/mcp",
			},
			{
				name: "local-files",
				title: "Local Files",
				description: "Inspect local documents",
				transport: "stdio",
				command: "npx",
				args: ["-y", "files-mcp"],
				env: { MODE: "safe" },
			},
		],
	})

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { loadSoundCatalog, saveSoundCatalog } = await import("$lib/server/integrations/sound-library")
	await runWithUserContext("user-1", async () => {
		const catalog = await loadSoundCatalog()
		catalog.presets.push({
			name: "calm-slow-breathing",
			description: "Calm breathing",
			sequence: `${catalog.recordings[0].name} pause-1s`,
			enabled: false,
			loop: true,
		})
		await saveSoundCatalog(catalog)
	})
	page = await context.newPage()
	await page.route("**/api/health", (route) =>
		route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ llm: { models: [] } }) }),
	)
	await page.route("**/api/tools", (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ profiles: [], tools: [], mcp: { ok: true } }),
		}),
	)
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	const { shutdownPool } = await import("$lib/server/integrations/mcp-pool")
	await shutdownPool()
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/integrations/mcp-pool")
	vi.doUnmock("$lib/server/integrations/breathing-output")
})

describe("conversation compaction settings", () => {
	it("saves the recent window, router model and prompt and restores them after a browser reload", async () => {
		await page.route("**/api/settings/compaction/models", (route) =>
			route.fulfill({
				json: {
					models: [
						{ id: "subconcious", name: "subconcious → Gemma CPU" },
						{ id: "gemma4-26b-a4b-iq2m-cpu-32k", name: "Gemma 4 26B CPU (32K)" },
					],
				},
			}),
		)
		await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Compaction", exact: true }).click()
		const window = page.getByRole("textbox", { name: "Recent messages to keep uncompacted", exact: true })
		await window.fill("5")
		await page.getByRole("combobox", { name: "Subconscious model", exact: true }).click()
		await page.getByRole("option", { name: "Gemma 4 26B CPU (32K)", exact: true }).click()
		const prompt =
			"Summarize the meaning of this message into a single short paragraph using as few words as possible, preserving the conversational thread."
		await page.getByRole("textbox", { name: "Compaction prompt", exact: true }).fill(prompt)
		const saving = page.waitForResponse(
			(r) => r.url().endsWith("/api/settings/device") && r.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await saving).ok()).toBe(true)
		const expected = { recentMessages: 5, model: "gemma4-26b-a4b-iq2m-cpu-32k", prompt }
		expect(await (await context.request.get(`${baseURL}/api/settings`)).json()).toMatchObject({
			chatCompaction: expected,
		})
		expect(JSON.parse(readFileSync(join(claraDir, "shared", "settings.json"), "utf8"))).toMatchObject({
			chatCompaction: expected,
		})
		await page.reload({ waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Compaction", exact: true }).click()
		await window.waitFor({ state: "visible" })
		expect(await window.inputValue()).toBe("5")
		await expect
			.poll(() => page.getByRole("combobox", { name: "Subconscious model", exact: true }).inputValue())
			.toBe("Gemma 4 26B CPU (32K)")
		expect(await page.getByRole("textbox", { name: "Compaction prompt", exact: true }).inputValue()).toBe(prompt)
		await page.screenshot({ path: "/tmp/clara-compaction-settings.png", fullPage: true })
		await page.unroute("**/api/settings/compaction/models")
	})
})

describe("audio mix settings", () => {
	it("saves independent gains and the owned default preset, then preserves them after reload", async () => {
		await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Runtime" }).click()
		const speech = page.getByRole("slider", { name: "Speech volume" })
		const breath = page.getByRole("slider", { name: "Breathing volume" })
		await speech.press("Home")
		for (let i = 0; i < 60; i++) await speech.press("ArrowRight")
		await breath.press("Home")
		for (let i = 0; i < 20; i++) await breath.press("ArrowRight")
		await page.getByRole("combobox", { name: "Default breathing sound" }).click()
		await page.getByRole("option", { name: "calm-slow-breathing (looping preset)", exact: true }).click()
		await page.screenshot({ path: "/tmp/clara-audio-mix-settings.png", fullPage: true })
		const deviceSave = page.waitForResponse(
			(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
		)
		const preferenceSave = page.waitForResponse(
			(response) =>
				response.url().endsWith("/api/settings/user-preferences") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await deviceSave).ok()).toBe(true)
		expect((await preferenceSave).ok()).toBe(true)
		const saved = await context.request.get(`${baseURL}/api/settings`)
		expect(await saved.json()).toMatchObject({
			speechVolume: 0.6,
			breathingVolume: 0.2,
			defaultBreathingPreset: "sfx:calm-slow-breathing",
		})
		const deviceFile = join(claraDir, "shared", "settings.json")
		expect(JSON.parse(readFileSync(deviceFile, "utf8"))).toMatchObject({ speechVolume: 0.6, breathingVolume: 0.2 })
		expect(statSync(deviceFile).mode & 0o777).toBe(0o600)
		expect(JSON.parse(readFileSync(join(claraDir, "users/user-1/settings.json"), "utf8"))).toMatchObject({
			defaultBreathingPreset: "sfx:calm-slow-breathing",
		})
		expect(breathingStart).toHaveBeenCalledWith(
			expect.objectContaining({ filename: "sfx:calm-slow-breathing" }),
			expect.any(String),
			1,
			undefined,
			true,
			true,
			0,
		)
		await page.reload()
		expect(await page.getByRole("slider", { name: "Speech volume" }).getAttribute("aria-valuenow")).toBe("60")
		expect(await page.getByRole("slider", { name: "Breathing volume" }).getAttribute("aria-valuenow")).toBe("20")
		await expect
			.poll(() => page.getByRole("combobox", { name: "Default breathing sound" }).inputValue())
			.toBe("calm-slow-breathing (looping preset)")
	})

	it("rejects a missing default before changing preferences and supports Off", async () => {
		const invalid = await context.request.post(`${baseURL}/api/settings/user-preferences`, {
			data: { workspace: "", defaultBreathingPreset: "missing.wav" },
		})
		expect(invalid.status()).toBe(400)
		const retained = await context.request.get(`${baseURL}/api/settings`)
		expect(await retained.json()).toMatchObject({ defaultBreathingPreset: "sfx:calm-slow-breathing" })
		await page.getByRole("combobox", { name: "Default breathing sound" }).click()
		await page.getByRole("option", { name: "Off", exact: true }).click()
		const preferenceSave = page.waitForResponse(
			(response) =>
				response.url().endsWith("/api/settings/user-preferences") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await preferenceSave).ok()).toBe(true)
		const saved = await context.request.get(`${baseURL}/api/settings`)
		expect(await saved.json()).toMatchObject({ defaultBreathingPreset: "" })
	})
})

describe("MCP settings editor", () => {
	it("edits an existing server's discovery metadata and connection fields", async () => {
		await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Tools" }).click()
		await page.getByRole("button", { name: "Edit server" }).first().click()

		await page.getByLabel("Title").fill("Web Search")
		await page.getByLabel("Description").fill("Find current information on the public web")
		await page.getByLabel("URL", { exact: true }).fill("http://127.0.0.1:18001/mcp")
		await page.getByRole("button", { name: "Save changes" }).click()

		const saved = page.waitForResponse(
			(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await saved).ok()).toBe(true)

		const response = await context.request.get(`${baseURL}/api/settings`)
		const settings = (await response.json()) as { mcpServers: Record<string, unknown>[] }
		expect(settings.mcpServers[0]).toMatchObject({
			name: "searxng",
			title: "Web Search",
			description: "Find current information on the public web",
			transport: "http",
			url: "http://127.0.0.1:18001/mcp",
		})
	})

	it("preserves stdio connection fields while editing discovery metadata", async () => {
		await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Tools" }).click()
		await page.getByRole("button", { name: "Edit server" }).nth(1).click()

		await page.getByLabel("Description").fill("Read and organize local documents")
		await page.getByRole("button", { name: "Save changes" }).click()
		const saved = page.waitForResponse(
			(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await saved).ok()).toBe(true)

		const response = await context.request.get(`${baseURL}/api/settings`)
		const settings = (await response.json()) as { mcpServers: Record<string, unknown>[] }
		expect(settings.mcpServers[1]).toMatchObject({
			name: "local-files",
			title: "Local Files",
			description: "Read and organize local documents",
			transport: "stdio",
			command: "npx",
			args: ["-y", "files-mcp"],
			env: { MODE: "safe" },
		})
	})
})

it("retains the browser draft after a failed file save and succeeds when storage is restored", async () => {
	await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
	const key = page.getByLabel("API key", { exact: true })
	await key.fill("retry-test-key")
	const file = join(claraDir, "shared/settings.json")
	const previous = readFileSync(file)
	renameSync(file, `${file}.retained`)
	mkdirSync(file)
	try {
		const failed = page.waitForResponse(
			(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await failed).status()).toBe(500)
		await expect.poll(() => key.inputValue()).toBe("retry-test-key")
		await page.getByText("unsaved", { exact: true }).waitFor({ state: "visible" })
		await expect.poll(() => page.getByRole("button", { name: "Save", exact: true }).isEnabled()).toBe(true)
		expect(readFileSync(`${file}.retained`)).toEqual(previous)
	} finally {
		rmSync(file, { recursive: true })
		renameSync(`${file}.retained`, file)
	}
	const saved = page.waitForResponse(
		(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ llmApiKey: "retry-test-key" })
	await page.reload()
	await expect.poll(() => page.getByLabel("API key", { exact: true }).inputValue()).toBe("retry-test-key")
})

it("shows Songya configuration and persists automatic-recall settings", async () => {
	await page.route("**/api/memory/configuration", (route) =>
		route.fulfill({
			json: {
				engine: "songya",
				store: "/fixture/memory",
				config: "/fixture/memory/config.json",
				model: "fixture",
				base_url: "http://embed/v1",
				incomplete: false,
				owners: ["user-1", "clara"],
			},
		}),
	)
	try {
		await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Memory", exact: true }).click()
		await page.getByText("Songya memory", { exact: true }).waitFor()
		const panel = page.getByRole("tabpanel", { name: "Memory", exact: true })
		expect(await panel.innerText()).toContain("/fixture/memory")
		for (const label of [
			"Memory scope",
			"Memory collection",
			"Embedding model",
			"Review prompt",
			"Revision prompt",
		])
			expect(await page.getByLabel(label, { exact: true }).count()).toBe(0)
		const recall = page.getByLabel("Recall relevant memories automatically", { exact: true })
		await recall.uncheck()
		const saved = page.waitForResponse(
			(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await saved).ok()).toBe(true)
		expect(JSON.parse(readFileSync(join(claraDir, "shared/settings.json"), "utf8"))).toMatchObject({
			memoryContext: { enabled: false },
		})
		await page.reload()
		await page.getByRole("tab", { name: "Memory", exact: true }).click()
		await expect.poll(() => recall.isChecked()).toBe(false)
		await page.setViewportSize({ width: 390, height: 844 })
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
		await page.setViewportSize({ width: 1280, height: 900 })
	} finally {
		await page.unroute("**/api/memory/configuration")
	}
})
