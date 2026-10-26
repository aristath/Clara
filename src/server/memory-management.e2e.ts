import { mkdtempSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { MemoryRecallPreview } from "@clara/shared"

let root: string,
	server: ServerType,
	embeddings: Server,
	browser: Browser,
	context: BrowserContext,
	page: Page,
	baseURL: string
const longMemory = `${"Rowan enjoys repairing bicycles and describes each repair in detail. ".repeat(24)}\nThe complete account ends here.`
beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-memory-management-"))
	mkdirSync(join(root, "shared"), { recursive: true })
	embeddings = createServer((req, res) => {
		let body = ""
		req.on("data", (b: Buffer) => {
			body += b.toString()
		})
		req.on("end", () => {
			const { input } = JSON.parse(body) as { input: string[] }
			res.setHeader("content-type", "application/json")
			res.end(
				JSON.stringify({
					data: input.map((text, index) => ({
						index,
						embedding: text.toLowerCase().includes("garden") ? [1, 0] : [0, 1],
					})),
				}),
			)
		})
	})
	await new Promise<void>((resolve) => embeddings.listen(0, "127.0.0.1", resolve))
	const port = (embeddings.address() as { port: number }).port
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const { saveDeviceSettings } = await import("$lib/server/core/settings")
	saveDeviceSettings({
		llmBaseUrl: "http://unused/v1",
		llmApiKey: "local",
		defaultModel: "unused",
		mcpServers: [],
		memoryStore: {
			backend: "markdown",
			mem0: {
				userId: "user-1",
				collectionName: "memories",
				embeddingBaseUrl: `http://127.0.0.1:${port}/v1`,
				embeddingModel: "test",
				embeddingDims: 2,
			},
		},
		memoryContext: {
			enabled: true,
			user: { limit: 3, minScore: 0.8 },
			assistant: { limit: 1, minScore: 0.9 },
			timeoutMs: 10000,
		},
	})
	const { MarkdownMemoryEngine } = await import("$lib/server/memory/markdown-engine")
	const { createMemoryRecord } = await import("$lib/server/memory/records")
	const engine = new MarkdownMemoryEngine(join(root, "users/user-1/memories/memories"))
	for (let i = 0; i < 29; i++)
		await createMemoryRecord(engine, {
			id: `sample-${i}`,
			body: `Rowan’s independent memory ${i} concerns repairing bicycles. It is a complete standalone account with enough detail to read comfortably on a phone.${i === 28 ? `\n${longMemory}` : ""}`,
		})
	await createMemoryRecord(
		engine,
		{
			id: "garden",
			body: "Rowan’s garden seeds are in a GREEN ARMY BOX.",
			taxonomies: { people: [{ type: "text", text: "Rowan" }], topics: [{ type: "text", text: "garden" }] },
		},
		{ original_account: "These are my exact garden words." },
	)
	const garden = await engine.run("get", { id: "garden" })
	await engine.run("patch", {
		id: "garden",
		expected_hash: garden.hash,
		changes: {
			sources: [{ session_id: "source-chat", message_id: 17, part: 0, recorded_at: "2026-01-01T00:00:00Z" }],
		},
	})
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const app = createApp()
	const appPort = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${appPort}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({
		baseURL,
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	})
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.setDefaultTimeout(10000)
	await page.route("**/api/sessions/source-chat/messages", (route) =>
		route.fulfill({
			json: [
				{
					id: 17,
					role: "user",
					created_at: 1,
					content: { version: 1, parts: [{ type: "text", text: "The original test message." }] },
				},
			],
		}),
	)
	await page.route("**/api/health", (route) => route.fulfill({ json: { llm: { models: [] } } }))
}, 120000)
afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	embeddings?.closeAllConnections()
	await new Promise<void>((resolve) => (embeddings ? embeddings.close(() => resolve()) : resolve()))
	vi.doUnmock("$lib/server/core/paths")
	if (root) rmSync(root, { recursive: true, force: true })
})
it("keeps browsing and paging on screen, with a focused phone editor and save-and-next", async () => {
	await page.goto("/app/memory")
	await page.locator(".memory-row-button").first().waitFor()
	expect(await page.getByRole("dialog").count()).toBe(0)
	const pager = await page.getByRole("navigation", { name: "Memory pages, bottom" }).boundingBox()
	expect(pager!.y + pager!.height).toBeLessThanOrEqual(844)
	const fullText = page.locator(".memory-row-button .memory-prose").filter({ hasText: longMemory })
	await fullText.waitFor()
	expect(await fullText.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true)
	await page.screenshot({ path: "/tmp/clara-memories-phone-browse.png", fullPage: true })
	const list = page.locator(".memory-browse-scroll")
	await list.evaluate((node) => {
		node.scrollTop = 500
	})
	await list.locator(".memory-row-button").nth(8).click()
	const preserved = await list.evaluate((node) => node.scrollTop)
	await page
		.getByRole("dialog", { name: "Edit memory", exact: true })
		.getByRole("button", { name: "Close memory editor" })
		.click()
	await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBe(preserved)
	await list.evaluate((node) => {
		node.scrollTop = 0
	})
	await page.locator(".memory-row-button").filter({ hasText: "GREEN ARMY BOX" }).click()
	const editor = page.getByRole("dialog", { name: "Edit memory", exact: true })
	await editor.waitFor()
	await expect.poll(() => editor.getByLabel("Memory", { exact: true }).inputValue()).toContain("GREEN ARMY BOX")
	await editor.getByRole("button", { name: "Original accounts and sources", exact: true }).click()
	await editor.getByText("These are my exact garden words.", { exact: true }).waitFor()
	await editor.getByRole("button", { name: "View user message #17", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Source message #17", exact: true })
		.getByText("The original test message.", { exact: true })
		.waitFor()
	await page.keyboard.press("Escape")
	await editor.waitFor()
	await expect.poll(() => page.getByRole("dialog").count()).toBe(1)
	await editor.getByRole("button", { name: "Original accounts and sources", exact: true }).click()
	await editor.getByLabel("Memory", { exact: true }).fill("Rowan’s garden seeds are in a BLUE CUPBOARD.")
	await page.screenshot({ path: "/tmp/clara-memories-phone-editor.png", fullPage: true })
	await page.evaluate(() => {
		Object.defineProperty(window.visualViewport!, "height", { value: 480, configurable: true })
		window.visualViewport!.dispatchEvent(new Event("resize"))
	})
	await expect
		.poll(async () => {
			const box = await editor.locator(".memory-editor-footer").boundingBox()
			return box!.y + box!.height
		})
		.toBeLessThanOrEqual(480)
	await page.evaluate(() => {
		Reflect.deleteProperty(window.visualViewport!, "height")
		window.visualViewport!.dispatchEvent(new Event("resize"))
	})
	const saved = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith("/memories/garden"))
	await editor.getByRole("button", { name: "Save and next", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	await expect.poll(() => editor.getByLabel("Memory", { exact: true }).inputValue()).toContain("independent memory")
	await editor.getByText("2/25", { exact: true }).waitFor()
	await editor.getByRole("button", { name: "Close memory editor" }).click()
	await page
		.getByRole("navigation", { name: "Memory pages, bottom" })
		.getByRole("button", { name: "Next", exact: true })
		.click()
	await page.getByRole("navigation", { name: "Memory pages, top" }).getByText("2 / 2", { exact: true }).waitFor()
	expect(await page.locator(".memory-row-button").count()).toBe(5)
})
it("tests actual embedding recall, edits from a match, and refreshes results without losing the message", async () => {
	await page.getByRole("tab", { name: "Test recall", exact: true }).click()
	await page.getByLabel("Message to test").fill("Where are the garden seeds?")
	const response = page.waitForResponse((r) => r.url().endsWith("/api/memory/recall-preview"))
	await page.getByRole("button", { name: "Test recall", exact: true }).click()
	const result = (await (await response).json()) as MemoryRecallPreview
	expect(result.candidates.find((c) => c.id === "garden")?.reason).toBe("included")
	expect(result.candidates.filter((c) => c.reason === "included")).toHaveLength(1)
	expect(result.candidates).toHaveLength(30)
	expect(result.candidates.some((c) => c.score === 0 && c.reason === "outside_limit")).toBe(true)
	expect(result.candidates.map((c) => c.score)).toEqual(
		result.candidates.map((c) => c.score).sort((a, b) => (b ?? -Infinity) - (a ?? -Infinity)),
	)
	await expect.poll(() => page.locator(".memory-recall-result").count()).toBe(30)
	await page.getByText("Showing all 30 memories, highest score first.", { exact: true }).waitFor()
	await page.getByText("1 memory would be recalled", { exact: true }).waitFor()
	await page.screenshot({ path: "/tmp/clara-memories-phone-recall.png", fullPage: true })
	await page.locator(".memory-recall-result").filter({ hasText: "BLUE CUPBOARD" }).click()
	const editor = page.getByRole("dialog", { name: "Edit memory", exact: true })
	await editor
		.getByLabel("Memory", { exact: true })
		.fill("Rowan’s garden seeds are in a BLUE CUPBOARD beside the window.")
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor.getByText("Saved", { exact: true }).waitFor()
	await editor.getByRole("button", { name: "Close memory editor" }).click()
	await editor.waitFor({ state: "hidden" })
	expect(await page.getByLabel("Message to test").inputValue()).toBe("Where are the garden seeds?")
	await page
		.locator(".memory-recall-result")
		.getByText("Rowan’s garden seeds are in a BLUE CUPBOARD beside the window.", { exact: true })
		.waitFor()
	expect(
		readdirSync(join(root, "users/user-1/memories/memories/records")).filter((n) => n.endsWith(".md")),
	).toHaveLength(30)
	expect(
		existsSync(join(root, "users/user-1/chats"))
			? readdirSync(join(root, "users/user-1/chats")).filter((n) => n.endsWith(".md"))
			: [],
	).toHaveLength(0)
})
it("authors a memory without leaving the list, and protects a draft when closing", async () => {
	await page.getByRole("button", { name: "New memory", exact: true }).click()
	const editor = page.getByRole("dialog", { name: "New memory", exact: true })
	await editor.getByLabel("Memory", { exact: true }).fill("Rowan finds joy in repairing old bicycles.")
	await editor.getByRole("button", { name: "Close memory editor" }).click()
	await page.getByRole("dialog", { name: "Discard changes?", exact: true }).waitFor()
	await page.getByRole("button", { name: "Keep editing", exact: true }).click()
	expect(await editor.getByLabel("Memory", { exact: true }).inputValue()).toBe(
		"Rowan finds joy in repairing old bicycles.",
	)
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor.waitFor({ state: "hidden" })
	await page.getByRole("tab", { name: "Browse", exact: true }).click()
	expect(
		readdirSync(join(root, "users/user-1/memories/memories/records")).filter((n) => n.endsWith(".md")),
	).toHaveLength(31)
	await page.getByRole("button", { name: "Open created memory", exact: true }).click()
	const savedEditor = page.getByRole("dialog", { name: "Edit memory", exact: true })
	await expect
		.poll(() => savedEditor.getByLabel("Memory", { exact: true }).inputValue())
		.toBe("Rowan finds joy in repairing old bicycles.")
	await savedEditor.getByRole("button", { name: "Delete memory", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Delete memory?", exact: true })
		.getByRole("button", { name: "Keep editing", exact: true })
		.click()
	await savedEditor.getByRole("button", { name: "Delete memory", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Delete memory?", exact: true })
		.getByRole("button", { name: "Delete memory", exact: true })
		.click()
	await savedEditor.waitFor({ state: "hidden" })
	expect(
		readdirSync(join(root, "users/user-1/memories/memories/records")).filter((n) => n.endsWith(".md")),
	).toHaveLength(30)
	await expect.poll(() => page.locator(".memory-toolbar .mantine-Badge-root").textContent()).toBe("30")
	await page.setViewportSize({ width: 320, height: 568 })
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	const title = await page.locator(".memory-toolbar h2").boundingBox()
	expect(title!.height).toBeLessThan(30)
	await page.screenshot({ path: "/tmp/clara-memories-small-phone.png", fullPage: true })
	await page.setViewportSize({ width: 1440, height: 1000 })
	await page
		.getByRole("navigation", { name: "Memory pages, top" })
		.getByRole("button", { name: "Previous", exact: true })
		.click()
	const rows = page.locator(".memory-browse .memory-row-button")
	await expect.poll(() => rows.count()).toBe(25)
	const first = await rows.nth(0).boundingBox()
	const second = await rows.nth(1).boundingBox()
	expect(second!.x).toBe(first!.x)
	expect(second!.y).toBeGreaterThanOrEqual(first!.y + first!.height)
	const fullText = rows.locator(".memory-prose").filter({ hasText: longMemory })
	expect(await fullText.evaluate((node) => node.scrollHeight <= node.clientHeight)).toBe(true)
	await page.screenshot({ path: "/tmp/clara-memories-desktop.png", fullPage: true })
})

it("edits both revision prompts, preserves them across reload and restores defaults independently", async () => {
	await page.setViewportSize({ width: 1280, height: 1000 })
	await page.goto("/app/settings")
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	const writer = page.getByRole("textbox", { name: "Revision prompt", exact: true }),
		reviewer = page.getByRole("textbox", { name: "Review prompt", exact: true })
	await writer.waitFor()
	await expect.poll(() => writer.inputValue()).toContain("Incorporate the incoming account")
	const originalWriter = await writer.inputValue(),
		originalReviewer = await reviewer.inputValue()
	expect(originalReviewer).toContain("Review the proposed plan")
	await writer.fill("Preserve the complete subject account and its voice.")
	await reviewer.fill("Review previous, incoming and proposed accounts; repair missing meaning.")
	let saved = page.waitForResponse((r) => r.url().endsWith("/api/settings/device") && r.request().method() === "POST")
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	await page.reload()
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	await expect.poll(() => writer.inputValue()).toBe("Preserve the complete subject account and its voice.")
	expect(await reviewer.inputValue()).toBe("Review previous, incoming and proposed accounts; repair missing meaning.")
	await page.getByRole("button", { name: "Use default revision prompt", exact: true }).click()
	saved = page.waitForResponse((r) => r.url().endsWith("/api/settings/device") && r.request().method() === "POST")
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	await page.reload()
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	await expect.poll(() => writer.inputValue()).toBe(originalWriter)
	expect(await reviewer.inputValue()).toBe("Review previous, incoming and proposed accounts; repair missing meaning.")
	await page.getByRole("button", { name: "Use default review prompt", exact: true }).click()
	saved = page.waitForResponse((r) => r.url().endsWith("/api/settings/device") && r.request().method() === "POST")
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	await page.reload()
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	await expect.poll(() => reviewer.inputValue()).toBe(originalReviewer)
	await page.screenshot({ path: "/tmp/clara-revision-settings.png", fullPage: true })
})
