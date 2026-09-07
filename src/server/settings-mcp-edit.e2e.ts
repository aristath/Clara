import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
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

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-mcp-settings-"))
	mkdirSync(join(claraDir, "tasks"), { recursive: true })

	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/integrations/mcp-pool", async (importOriginal) => ({
		...(await importOriginal<typeof import("$lib/server/integrations/mcp-pool")>()),
		reconcileMcpPool: vi.fn(),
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
	const { serve } = await import("@hono/node-server")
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
