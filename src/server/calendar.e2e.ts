import testConfig from "../../tests/config.ts"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CalendarEntry, CalendarEvent } from "@clara/shared"
import type { ServerType } from "@hono/node-server"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

function pad(value: number): string {
	return String(value).padStart(2, "0")
}

function dateTimeInput(value: Date): string {
	return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}`
}

function dateParts(value: Date): Record<string, number | string> {
	return {
		year: value.getFullYear(),
		month: value.getMonth() + 1,
		day: value.getDate(),
		hour: value.getHours(),
		minute: value.getMinutes(),
		timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
	}
}

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-calendar-"))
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

describe("calendar (browser e2e)", () => {
	it("authors and edits a recurring series while projecting every occurrence and dated todo", async () => {
		const start = new Date()
		start.setDate(start.getDate() + 7)
		start.setHours(10, 0, 0, 0)
		const end = new Date(start)
		end.setHours(11)

		await context.request.post(`${baseURL}/api/todos`, {
			data: { title: "Calendar todo", priority: "urgent", dueAt: dateParts(start) },
		})
		await page.goto(`${baseURL}/app/calendar`, { waitUntil: "domcontentloaded" })
		await page.getByRole("button", { name: "New" }).waitFor({ state: "visible" })
		await page.getByRole("button", { name: "New" }).click()
		await page.getByLabel("Title").fill("Weekly review")
		await page.getByLabel("Description").fill("Prepare the coming week")
		await page.getByLabel("Location").fill("Studio")
		await page.getByLabel("Starts").fill(dateTimeInput(start))
		await page.getByLabel("Ends").fill(dateTimeInput(end))
		await page.getByRole("combobox", { name: "Reminder" }).click()
		await page.getByRole("option", { name: "1 hour before" }).click()
		await page.getByRole("combobox", { name: "Repeat" }).click()
		await page.getByRole("option", { name: "Daily" }).click()
		await page.getByRole("combobox", { name: "Ends" }).click()
		await page.getByRole("option", { name: "After occurrences" }).click()
		await page.getByLabel("Occurrences").fill("3")

		const createResponse = page.waitForResponse(
			(response) => response.request().method() === "POST" && response.url().endsWith("/api/events"),
		)
		await page.getByRole("button", { name: "Add" }).click()
		const createdResponse = await createResponse
		expect(createdResponse.status()).toBe(201)
		const created = (await createdResponse.json()) as CalendarEvent
		expect(created).toMatchObject({
			title: "Weekly review",
			metadata: { location: "Studio", reminderMinutesBefore: 60 },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		})

		await expect.poll(async () => page.getByText("Weekly review", { exact: true }).count()).toBe(3)
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		expect(await page.locator(".calendar-screen").textContent()).toContain("Calendar todo")
		expect(await page.locator(".calendar-screen").textContent()).not.toContain("urgent")
		if (testConfig.e2eScreenshot) {
			await page.screenshot({ path: testConfig.e2eScreenshot, fullPage: true })
		}

		const rangeResponse = await context.request.get(
			`${baseURL}/api/calendar?from=${start.getTime() - 86_400_000}&to=${start.getTime() + 4 * 86_400_000}`,
		)
		expect(rangeResponse.ok()).toBe(true)
		const projected = (await rangeResponse.json()) as { entries: CalendarEntry[]; truncated: boolean }
		const occurrences = projected.entries.filter((entry) => entry.kind === "event" && entry.sourceId === created.id)
		expect(occurrences).toHaveLength(3)
		expect(new Set(occurrences.map((entry) => entry.id)).size).toBe(3)
		expect(occurrences.every((entry) => entry.seriesAt?.day === start.getDate())).toBe(true)

		await page.locator(".calendar-agenda-main").filter({ hasText: "Weekly review" }).nth(1).click()
		expect(await page.getByLabel("Starts").inputValue()).toBe(dateTimeInput(start))
		await page.getByLabel("Location").fill("Home office")
		const updateResponse = page.waitForResponse(
			(response) =>
				response.request().method() === "PATCH" && response.url().endsWith(`/api/events/${created.id}`),
		)
		await page.getByRole("button", { name: "Save" }).click()
		const updated = await updateResponse
		expect(updated.ok()).toBe(true)
		expect(updated.request().postDataJSON()).toMatchObject({
			at: dateParts(start),
			metadata: { location: "Home office", reminderMinutesBefore: 60 },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		})
	})
})
