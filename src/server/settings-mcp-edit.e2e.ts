import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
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
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-mcp-settings-"))
	mkdirSync(join(claraDir, "tasks"), { recursive: true })
	const presetDir = join(claraDir, "users", "user-1", "breathing-presets")
	mkdirSync(presetDir, { recursive: true })
	const bytes = Buffer.alloc(44 + 16 * 96000)
	bytes.write("RIFF")
	bytes.writeUInt32LE(bytes.length - 8, 4)
	bytes.write("WAVEfmt ", 8)
	bytes.writeUInt32LE(16, 16)
	bytes.writeUInt16LE(1, 20)
	bytes.writeUInt16LE(1, 22)
	bytes.writeUInt32LE(48000, 24)
	bytes.writeUInt32LE(96000, 28)
	bytes.writeUInt16LE(2, 32)
	bytes.writeUInt16LE(16, 34)
	bytes.write("data", 36)
	bytes.writeUInt32LE(bytes.length - 44, 40)
	bytes.writeInt16LE(500, 500)
	writeFileSync(join(presetDir, "calm-slow-breathing.wav"), bytes)
	writeFileSync(
		join(presetDir, "calm-slow-breathing.json"),
		JSON.stringify({
			version: 1,
			description: "calm slow breathing",
			key: "calm slow breathing",
			filename: "calm-slow-breathing.wav",
			cyclesRequested: 3,
			durationSeconds: 16,
			createdAt: new Date().toISOString(),
			modelRevision: "test",
			adapter: "slow_breathing",
		}),
	)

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

	const { saveDeviceSettings } = await import("$lib/server/core/settings")
	saveDeviceSettings({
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

	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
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
	const { __resetPoolForTests } = await import("$lib/server/integrations/mcp-pool")
	await __resetPoolForTests()
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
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
						{ id: "slm", name: "slm → Gemma CPU" },
						{ id: "gemma4-26b-a4b-iq2m-cpu-32k", name: "Gemma 4 26B CPU (32K)" },
					],
				},
			}),
		)
		await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Compaction", exact: true }).click()
		const window = page.getByRole("textbox", { name: "Recent messages to keep uncompacted", exact: true })
		await window.fill("5")
		await page.getByRole("combobox", { name: "SLM model", exact: true }).click()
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
			.poll(() => page.getByRole("combobox", { name: "SLM model", exact: true }).inputValue())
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
		await page.getByRole("option", { name: "calm slow breathing", exact: true }).click()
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
			defaultBreathingPreset: "calm-slow-breathing.wav",
		})
		const deviceFile = join(claraDir, "shared", "settings.json")
		expect(JSON.parse(readFileSync(deviceFile, "utf8"))).toMatchObject({ speechVolume: 0.6, breathingVolume: 0.2 })
		expect(statSync(deviceFile).mode & 0o777).toBe(0o600)
		expect(JSON.parse(readFileSync(join(claraDir, "users/user-1/settings.json"), "utf8"))).toMatchObject({
			defaultBreathingPreset: "calm-slow-breathing.wav",
		})
		expect(breathingStart).toHaveBeenCalledWith(
			expect.objectContaining({ filename: "calm-slow-breathing.wav" }),
			expect.any(String),
			1,
			expect.any(AbortSignal),
			true,
		)
		await page.reload()
		expect(await page.getByRole("slider", { name: "Speech volume" }).getAttribute("aria-valuenow")).toBe("60")
		expect(await page.getByRole("slider", { name: "Breathing volume" }).getAttribute("aria-valuenow")).toBe("20")
		expect(await page.getByRole("combobox", { name: "Default breathing sound" }).inputValue()).toBe(
			"calm slow breathing",
		)
	})

	it("rejects a missing default before changing preferences and supports Off", async () => {
		const invalid = await context.request.post(`${baseURL}/api/settings/user-preferences`, {
			data: { contextSize: 0, workspace: "", defaultBreathingPreset: "missing.wav" },
		})
		expect(invalid.status()).toBe(400)
		const retained = await context.request.get(`${baseURL}/api/settings`)
		expect(await retained.json()).toMatchObject({ defaultBreathingPreset: "calm-slow-breathing.wav" })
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
	it("saves Common selections and uses them as the initial tool set before searching deferred tools", async () => {
		await page.route("**/api/tools", (route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					profiles: [],
					tools: [
						{
							name: "event_query",
							description: "Find calendar events",
							category: "Events",
							source: "builtin",
						},
						{
							name: "event_item_add",
							description: "Create a calendar event",
							category: "Events",
							source: "builtin",
						},
						{
							name: "mcp__searxng__web_search",
							description: "Search the web",
							category: "MCP",
							source: "mcp",
							serverName: "searxng",
						},
					],
					mcp: { ok: true },
				}),
			}),
		)
		await page.goto(`${baseURL}/app/settings`)
		await page.getByRole("tab", { name: "Tools", exact: true }).click()
		await page.getByRole("button", { name: "Events", exact: false }).click()
		await page.getByRole("checkbox", { name: "Common event_query", exact: true }).check()
		await page.locator(".tool-administration-group-toggle").filter({ hasText: "searxng" }).click()
		await page.getByRole("checkbox", { name: "Common mcp__searxng__web_search", exact: true }).check()
		const saved = page.waitForResponse(
			(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await saved).ok()).toBe(true)
		const { loadSettings } = await import("$lib/server/core/settings")
		const settings = await loadSettings()
		expect(settings.toolPermissions?.profiles.chat?.common).toEqual(["event_query", "mcp__searxng__web_search"])
		await page.reload()
		await page.getByRole("tab", { name: "Tools", exact: true }).click()
		await page.getByRole("button", { name: "Events", exact: false }).click()
		expect(await page.getByRole("checkbox", { name: "Common event_query", exact: true }).isChecked()).toBe(true)
		const { createRunToolExposure } = await import("$lib/server/chat/tool-exposure")
		const { toolResultToText } = await import("$lib/server/tools/types")
		const exposure = createRunToolExposure({
			permissionScope: { profile: "chat", settings },
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
		})
		const names = () =>
			exposure.visibleTools().flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
		expect(names()).toEqual(["tool_search", "event_query"])
		const found = JSON.parse(
			toolResultToText(await exposure.execute("tool_search", { query: "event_item_add", limit: 1 })),
		) as { tools: { name: string }[] }
		expect(found.tools[0].name).toBe("event_item_add")
		expect(names()).toContain("event_item_add")
	})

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

it("configures Markdown memory without materializing inherited settings, and preserves it across reloads", async () => {
	await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	await page.getByText("Saved storage locations", { exact: true }).waitFor({ state: "visible" })
	const panel = page.getByRole("tabpanel", { name: "Memory", exact: true })
	const scope = page.getByLabel("Memory scope", { exact: true })
	const model = page.getByLabel("Embedding model", { exact: true })
	expect(await scope.inputValue()).toBe("")
	expect(await scope.getAttribute("placeholder")).toBe("clara")
	expect(await panel.innerText()).toContain(join(claraDir, "users/clara/memories/clara_memories"))
	for (const retired of ["Duplicate threshold", "PGVector", "Advanced vector config JSON"])
		expect(await panel.innerText()).not.toContain(retired)
	await page.getByLabel("Memory backend", { exact: true }).selectOption("markdown")
	await model.fill("test-memory-embedding")
	const saved = page.waitForResponse(
		(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	const device = JSON.parse(readFileSync(join(claraDir, "shared/settings.json"), "utf8")) as {
		memoryStore: { backend: string; mem0: Record<string, unknown> }
	}
	expect(device.memoryStore).toEqual({ backend: "markdown", mem0: { embeddingModel: "test-memory-embedding" } })
	await page.reload()
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	await expect.poll(() => model.inputValue()).toBe("test-memory-embedding")
	expect(await scope.inputValue()).toBe("")
	await model.fill("")
	const cleared = page.waitForResponse(
		(response) => response.url().endsWith("/api/settings/device") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await cleared).ok()).toBe(true)
	const afterClear = JSON.parse(readFileSync(join(claraDir, "shared/settings.json"), "utf8")) as {
		memoryStore: { mem0: Record<string, unknown> }
	}
	expect(afterClear.memoryStore.mem0).toEqual({})
	await page.getByText("Saved storage locations", { exact: true }).waitFor({ state: "visible" })
	await page.setViewportSize({ width: 1440, height: 1000 })
	await page.screenshot({ path: "/tmp/clara-markdown-memory-settings-desktop.png", fullPage: true })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-markdown-memory-settings-mobile.png", fullPage: true })
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	await page.setViewportSize({ width: 1280, height: 900 })
})
