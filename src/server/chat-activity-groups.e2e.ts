import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { MessagePart } from "@clara/shared"

let directory: string, server: ServerType, browser: Browser, context: BrowserContext, baseURL: string, sessionId: string
let sourceMessageId: number
beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "clara-activity-groups-"))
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
	const { saveProfiles } = await import("$lib/server/core/users")
	await saveProfiles([{ id: "user-1", label: "User 1" }])
	const { saveDeviceSettings, loadDeviceSettings } = await import("$lib/server/core/settings")
	saveDeviceSettings({ ...loadDeviceSettings(), llmBaseUrl: "http://127.0.0.1:1/v1", mcpServers: [] })
	const { createChatSession, appendChatMessage } = await import("$lib/server/chat/sessions")
	sessionId = createChatSession("Grouped activity example").id
	appendChatMessage(sessionId, "user", "Correct the example record.")
	const action = (id: string, name: string): MessagePart[] => [
		{ type: "tool_call", id, name, args: { query: "example" } },
		{ type: "tool_result", id, name, result: JSON.stringify({ ok: true, record: "example" }) },
	]
	appendChatMessage(sessionId, "assistant", {
		version: 2,
		parts: [
			{
				type: "text",
				text: "<think>Check the correction.</think>You're right. Let me correct the **example**.\n\n",
			},
			...action("list", "tools_list"),
		],
	})
	sourceMessageId = appendChatMessage(sessionId, "assistant", {
		version: 2,
		parts: [
			{ type: "text", text: "<think>Look up the existing record.</think>" },
			...action("query", "memory_query"),
		],
	})!.id
	appendChatMessage(sessionId, "assistant", {
		version: 2,
		parts: [
			{ type: "text", text: "<think>Save the corrected record.</think>" },
			...action("record", "memory_record"),
		],
	})
	appendChatMessage(sessionId, "assistant", "The example is corrected.")
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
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
	if (directory) rmSync(directory, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})
it("groups saved continuations on desktop and mobile while keeping inspection, editing and reactions on the source message", async () => {
	const page = await context.newPage()
	try {
		await page.goto("/app/chat")
		const groups = page.locator(".activity-group")
		await groups.nth(1).waitFor()
		expect(await groups.count()).toBe(2)
		expect(await groups.nth(1).locator(":scope > summary").textContent()).toBe(
			"tools_list • Thinking • memory_query • Thinking • memory_record",
		)
		const pulse = await groups.nth(1).evaluate((node) => {
			node.setAttribute("data-processing", "true")
			return getComputedStyle(node.querySelector(".activity-label")!).animationName
		})
		expect(pulse).toBe("activity-pulse")
		await page.emulateMedia({ reducedMotion: "reduce" })
		expect(
			await groups
				.nth(1)
				.locator(".activity-label")
				.evaluate((node) => getComputedStyle(node).animationName),
		).toBe("none")
		await page.emulateMedia({ reducedMotion: "no-preference" })
		await groups.nth(1).evaluate((node) => node.setAttribute("data-processing", "false"))
		expect(await groups.evaluateAll((nodes) => nodes.every((node) => !(node as HTMLDetailsElement).open))).toBe(
			true,
		)
		await page.getByText("You're right. Let me correct the", { exact: false }).waitFor()
		await expect
			.poll(() => page.locator(".chat-message.assistant > .markdown-content > p strong").textContent())
			.toBe("example")
		expect(await groups.nth(1).locator(".activity-steps > li").count()).toBe(5)
		expect(await groups.nth(1).getByText("Look up the existing record.", { exact: true }).isVisible()).toBe(false)
		await page.screenshot({ path: "/tmp/clara-activity-collapsed.png", fullPage: true })
		await groups.nth(1).locator(":scope > summary").click()
		await groups.nth(1).getByText("Look up the existing record.", { exact: true }).waitFor()
		await page.screenshot({ path: "/tmp/clara-activity-expanded.png", fullPage: true })
		await groups
			.nth(1)
			.locator("button.structured-tool-details")
			.filter({ hasText: "Tool call: memory_query" })
			.click()
		await expect.poll(() => page.getByRole("dialog").locator("code").textContent()).toContain('"query": "example"')
		await page.keyboard.press("Escape")
		expect(await page.getByRole("group", { name: "Message actions", exact: true }).count()).toBe(0)
		const originalControls = groups.nth(1).locator(".activity-message-actions").first()
		await originalControls.getByRole("button", { name: "heart", exact: true }).click()
		await expect
			.poll(
				async () =>
					(await (await context.request.get(`/api/sessions/${sessionId}/reactions`)).json()) as Record<
						string,
						string
					>,
			)
			.toMatchObject({ [sourceMessageId]: "heart" })
		await groups.nth(1).getByText("Look up the existing record.", { exact: true }).click()
		await expect.poll(() => originalControls.getByRole("button").allTextContents()).toContain("Resend")
		await page.screenshot({ path: "/tmp/clara-message-actions.png", fullPage: true })
		await originalControls.getByRole("button", { name: "Edit response and thinking", exact: true }).click()
		await page.getByRole("textbox", { name: "Edit thinking 1", exact: true }).waitFor()
		expect(await page.getByRole("textbox", { name: "Edit thinking 1", exact: true }).inputValue()).toBe(
			"Look up the existing record.",
		)
		await page.getByRole("button", { name: "Cancel", exact: true }).click()
		await page.setViewportSize({ width: 390, height: 844 })
		if (!(await groups.nth(1).evaluate((node) => (node as HTMLDetailsElement).open)))
			await groups.nth(1).locator(":scope > summary").click()
		expect(await groups.nth(1).getByText("Save the corrected record.", { exact: true }).isVisible()).toBe(true)
		await page.screenshot({ path: "/tmp/clara-activity-expanded-mobile.png", fullPage: true })
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
		await page.reload()
		await page.locator(".activity-group").nth(1).waitFor()
		expect(await page.locator(".activity-group[open]").count()).toBe(0)
	} finally {
		await page.close()
	}
})
