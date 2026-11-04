import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TodoItem } from "@clara/shared"
import type { ServerType } from "@hono/node-server"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

async function createTodo(input: Record<string, unknown>): Promise<TodoItem> {
	const response = await context.request.post(`${baseURL}/api/todos`, { data: input })
	expect(response.ok(), await response.text()).toBe(true)
	return response.json() as Promise<TodoItem>
}

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-todos-"))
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

	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } })
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	page = await context.newPage()
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

describe("todos (browser e2e)", () => {
	it("returns one todo for overlapping HTTP creates and rejects a reused identity with different input", async () => {
		const input = { title: "HTTP retry", requestId: "http-todo-create" }
		const results = await Promise.all([createTodo(input), createTodo(input)])
		expect(results[0].id).toBe(results[1].id)
		const conflict = await context.request.post(`${baseURL}/api/todos`, {
			data: { ...input, title: "Changed intent" },
		})
		expect(conflict.status()).toBe(400)
		await context.request.delete(`${baseURL}/api/todos/${results[0].id}`)
		const repeated = await context.request.post(`${baseURL}/api/todos`, { data: input })
		expect(repeated.status()).toBe(400)
		expect(await repeated.text()).toContain("was deleted")
		const list = await context.request.get(`${baseURL}/api/todos?archived=all`)
		const snapshot = (await list.json()) as { todos: TodoItem[] }
		expect(snapshot.todos.some((todo) => todo.id === results[0].id)).toBe(false)
	})

	it("reorders by pointer and completes the native editor workflow against Core", async () => {
		const first = await createTodo({ title: "First", sortOrder: 0 })
		const second = await createTodo({ title: "Second", sortOrder: 1024 })
		const third = await createTodo({ title: "Third", sortOrder: 2048 })
		await createTodo({ title: "Blocked", sortOrder: -1024, dependencyIds: [first.id] })

		await page.goto(`${baseURL}/app/todos`, { waitUntil: "domcontentloaded" })
		await page.locator(".todo-row").first().waitFor({ state: "visible" })
		expect(await page.locator(".todo-title > span:first-child").allTextContents()).toEqual([
			"First",
			"Blocked",
			"Second",
			"Third",
		])

		const source = await page.getByRole("button", { name: "First", exact: true }).boundingBox()
		const target = await page.getByRole("button", { name: "Second", exact: true }).boundingBox()
		if (!source || !target) throw new Error("Todo drag targets are not visible")
		const reorderResponse = page.waitForResponse(
			(response) => response.request().method() === "PATCH" && response.url().endsWith(`/api/todos/${first.id}`),
		)
		await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
		await page.mouse.down()
		await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 })
		await page.mouse.up()
		const reordered = await reorderResponse
		expect(reordered.ok()).toBe(true)
		expect(reordered.request().postDataJSON()).toEqual({ sortOrder: 1536 })
		await expect
			.poll(async () => page.locator(".todo-title > span:first-child").allTextContents())
			.toEqual(["Second", "First", "Blocked", "Third"])
		await page.waitForTimeout(300)

		const thirdSource = await page.getByRole("button", { name: "Third", exact: true }).boundingBox()
		const firstTarget = await page.getByRole("button", { name: "First", exact: true }).boundingBox()
		if (!thirdSource || !firstTarget) throw new Error("Todo nesting drag targets are not visible")
		const nestingResponse = page.waitForResponse(
			(response) => response.request().method() === "PATCH" && response.url().endsWith(`/api/todos/${third.id}`),
		)
		await page.mouse.move(thirdSource.x + thirdSource.width / 2, thirdSource.y + thirdSource.height / 2)
		await page.mouse.down()
		await page.mouse.move(firstTarget.x + firstTarget.width / 2 + 72, firstTarget.y + firstTarget.height / 2, {
			steps: 12,
		})
		await page.mouse.up()
		const nested = await nestingResponse
		expect(nested.ok()).toBe(true)
		expect(nested.request().postDataJSON()).toMatchObject({ dependencyIds: [second.id] })
		await expect
			.poll(async () => page.locator(".todo-title > span:first-child").allTextContents())
			.toEqual(["Second", "Third", "First", "Blocked"])
		// Let drag-end animation and the sensor's temporary click suppression settle.
		await page.waitForTimeout(300)

		await page.getByRole("button", { name: "New" }).click()
		await page.locator("input[required]").fill("Weekly planning")
		await page.getByRole("textbox", { name: "Details" }).fill("Prepare the coming week")
		await page.locator('input[type="date"]').fill("2099-08-27")
		await page.locator('input[type="time"]').fill("14:05")
		await page.getByRole("combobox", { name: "Reminder" }).click()
		await page.getByRole("option", { name: "1 hour before" }).click()
		await page.getByRole("combobox", { name: "Repeat" }).click()
		await page.getByRole("option", { name: "Weekly" }).click()
		await page.getByLabel("Every").fill("2")
		await page.getByRole("combobox", { name: "Repeat ends" }).click()
		await page.getByRole("option", { name: "After occurrences" }).click()
		await page.getByLabel("Occurrences").fill("6")

		const createResponse = page.waitForResponse(
			(response) => response.request().method() === "POST" && response.url().endsWith("/api/todos"),
		)
		await page.getByRole("button", { name: "Save" }).click()
		const created = await createResponse
		expect(created.status()).toBe(201)
		const createdPayload = created.request().postDataJSON() as unknown as {
			dueAt: { timeZone?: string }
			[key: string]: unknown
		}
		expect(createdPayload).toMatchObject({
			title: "Weekly planning",
			description: "Prepare the coming week",
			dueAt: {
				year: 2099,
				month: 8,
				day: 27,
				hour: 14,
				minute: 5,
			},
			metadata: { reminderMinutesBefore: 60 },
			recurrence: { "@type": "RecurrenceRule", frequency: "weekly", interval: 2, count: 6 },
		})
		expect(createdPayload.dueAt).not.toHaveProperty("timeZone")

		const complete = page.getByLabel("Complete Blocked. Blocked until First")
		expect(await complete.isDisabled()).toBe(true)
	})
})
