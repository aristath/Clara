import { calendarConfig } from "$lib/server/events/engine"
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
	const at = dateParts(value)
	return `${at.year}-${pad(Number(at.month))}-${pad(Number(at.day))}T${pad(Number(at.hour))}:${pad(Number(at.minute))}`
}
function dateParts(value: Date): Record<string, number | string> {
	const timeZone = calendarConfig().timeZone
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-GB", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(value)
			.map(({ type, value }) => [type, value]),
	)
	return {
		year: +parts.year,
		month: +parts.month,
		day: +parts.day,
		hour: +parts.hour,
		minute: +parts.minute,
		timeZone,
	}
}

beforeAll(async () => {
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-e2e-calendar-")), ".clara")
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

	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({
		baseURL,
		viewport: { width: 390, height: 844 },
		timezoneId: "America/Los_Angeles",
	})
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	page = await context.newPage()
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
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
		await page.getByRole("textbox", { name: /^Starts/ }).fill(dateTimeInput(start))
		await page.getByLabel("Ends").fill(dateTimeInput(end))
		await page.getByRole("combobox", { name: "Reminder" }).click()
		await page.getByRole("option", { name: "1 hour before" }).click()
		await page.getByRole("combobox", { name: "Repeat" }).click()
		await page.getByRole("option", { name: "Daily" }).click()
		await page.getByRole("combobox", { name: "Repeat ends" }).click()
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
		expect(occurrences.every((entry) => entry.seriesAt?.day === dateParts(start).day)).toBe(true)

		await page.locator(".calendar-agenda-main").filter({ hasText: "Weekly review" }).nth(1).click()
		expect(
			(await page.getByRole("textbox", { name: /^Starts/ }).inputValue()).startsWith(dateTimeInput(start)),
		).toBe(true)
		await page.getByLabel("Location").fill("Home office")
		const updateResponse = page.waitForResponse(
			(response) =>
				response.request().method() === "PATCH" && response.url().endsWith(`/api/events/${created.id}`),
		)
		await page.getByRole("button", { name: "Save series" }).click()
		const updated = await updateResponse
		expect(updated.ok()).toBe(true)
		expect(updated.request().postDataJSON()).toMatchObject({
			at: Object.fromEntries(Object.entries(dateParts(start)).filter(([key]) => key !== "timeZone")),
			metadata: { location: "Home office", reminderMinutesBefore: 60 },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		})
	})
	it("creates and edits a leap-day birthday without inventing a year", async () => {
		await page.goto(`${baseURL}/app/calendar`)
		await page.getByRole("button", { name: "New", exact: true }).click()
		await page.getByRole("textbox", { name: /^Title/ }).fill("Yearless birthday")
		await page.getByLabel("Birthday without a known year").check()
		await page.getByLabel("Birthday month").fill("2")
		await page.getByLabel("Birthday day").fill("29")
		const createdResponse = page.waitForResponse(
			(response) => response.request().method() === "POST" && response.url().endsWith("/api/events"),
		)
		await page.getByRole("button", { name: "Add", exact: true }).click()
		const response = await createdResponse
		expect(response.status()).toBe(201)
		const created = (await response.json()) as CalendarEvent
		expect(created.at).toMatchObject({ month: 2, day: 29 })
		expect(created.at.year).toBeUndefined()
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		await page.getByLabel(/^Show from/).fill("2028-01-01")
		await page.getByLabel(/^Show through/).fill("2028-12-31")
		await page.getByRole("button", { name: "Show dates", exact: true }).click()
		await page.locator(".calendar-agenda-main").filter({ hasText: "Yearless birthday" }).click()
		expect(await page.getByLabel("Birthday without a known year").isChecked()).toBe(true)
		expect(await page.getByLabel("Birthday day").inputValue()).toBe("29")
		await page.getByLabel("Birthday day").fill("28")
		const changedResponse = page.waitForResponse(
			(response) =>
				response.request().method() === "PATCH" && response.url().endsWith(`/api/events/${created.id}`),
		)
		await page.getByRole("button", { name: "Save series", exact: true }).click()
		expect(((await (await changedResponse).json()) as CalendarEvent).at).toEqual(
			created.at.timeZone ? { month: 2, day: 28, timeZone: created.at.timeZone } : { month: 2, day: 28 },
		)
	})
	it("edits native additions, exclusions and a moved occurrence through ordinary controls", async () => {
		const start = new Date()
		start.setDate(start.getDate() + 10)
		start.setHours(10, 0, 0, 0)
		const at = (days: number) => {
			const date = new Date(start)
			date.setDate(date.getDate() + days)
			return date
		}
		const response = await context.request.post(`${baseURL}/api/events`, {
			data: {
				title: "Native series",
				at: dateParts(start),
				duration: "PT1H",
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
			},
		})
		const created = (await response.json()) as CalendarEvent
		await page.goto(`${baseURL}/app/calendar`)
		await page.locator(".calendar-agenda-main").filter({ hasText: "Native series" }).first().click()
		await page.getByText("Occurrence additions and exceptions", { exact: true }).click()
		await page.getByRole("button", { name: "Add occurrence", exact: true }).click()
		await page.getByLabel(/^Additional occurrence/).fill(dateTimeInput(at(5)))
		await page.getByRole("button", { name: "Exclude occurrence", exact: true }).click()
		await page.getByLabel(/^Excluded occurrence/).fill(dateTimeInput(at(1)))
		await page.getByRole("button", { name: "Add occurrence change", exact: true }).click()
		await page.getByLabel(/^Original occurrence/).fill(dateTimeInput(at(2)))
		await page.getByLabel("Cancel this occurrence", { exact: true }).uncheck()
		await page.getByLabel(/^Occurrence title/).fill("Moved cooking session")
		await page.getByLabel(/^Replacement date and time/).fill(dateTimeInput(at(4)))
		await page.getByLabel(/^Occurrence duration/).fill("PT2H")
		const changedResponse = page.waitForResponse(
			(response) =>
				response.request().method() === "PATCH" && response.url().endsWith(`/api/events/${created.id}`),
		)
		await page.getByRole("button", { name: "Save series", exact: true }).click()
		const saved = await changedResponse
		expect(saved.ok()).toBe(true)
		const source = (await saved.json()) as CalendarEvent
		expect(source.additionalDates).toHaveLength(1)
		expect(source.excludedDates).toHaveLength(1)
		expect(source.exceptions?.[0]).toMatchObject({
			originalStart: at(2).getTime(),
			replacement: { title: "Moved cooking session", duration: "PT2H" },
		})
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		const range = `from=${start.getTime() - 86400000}&to=${at(7).getTime()}`
		const projected = (await (await context.request.get(`${baseURL}/api/calendar?${range}`)).json()) as {
			entries: CalendarEntry[]
		}
		const entries = projected.entries.filter(
			(row: CalendarEntry) => row.sourceId === created.id && row.kind === "event",
		)
		expect(entries).toHaveLength(3)
		expect(entries.map((row: CalendarEntry) => row.startEpochMs)).toEqual([
			at(0).getTime(),
			at(4).getTime(),
			at(5).getTime(),
		])
		await page.getByRole("button", { name: "Actions for Moved cooking session", exact: true }).click()
		await page.getByRole("menuitem", { name: "Restore original occurrence", exact: true }).click()
		await expect
			.poll(
				async () =>
					((await (await context.request.get(`${baseURL}/api/events/${created.id}`)).json()) as CalendarEvent)
						.exceptions ?? [],
			)
			.toEqual([])
		await page.getByRole("button", { name: "Actions for Native series", exact: true }).first().click()
		await page.getByRole("menuitem", { name: "Cancel this occurrence", exact: true }).click()
		await expect
			.poll(
				async () =>
					((await (await context.request.get(`${baseURL}/api/events/${created.id}`)).json()) as CalendarEvent)
						.exceptions?.length,
			)
			.toBe(1)
		await page.screenshot({ path: "/tmp/clara-calendar-native.png", fullPage: true })
	})
	it("restores a fully cancelled series that has no agenda row", async () => {
		const start = new Date()
		start.setDate(start.getDate() + 15)
		start.setHours(10, 0, 0, 0)
		const response = await context.request.post(`${baseURL}/api/events`, {
			data: {
				title: "Hidden series",
				at: dateParts(start),
				recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 1 },
				exceptions: [{ originalStart: start.getTime() }],
			},
		})
		expect(response.ok()).toBe(true)
		const created = (await response.json()) as CalendarEvent
		await page.goto(`${baseURL}/app/calendar`)
		expect(await page.locator(".calendar-agenda-main").filter({ hasText: "Hidden series" }).count()).toBe(0)
		await page.getByRole("button", { name: "Manage events", exact: true }).click()
		await page
			.getByRole("dialog", { name: "Manage events", exact: true })
			.getByRole("button", { name: "Hidden series", exact: true })
			.click()
		await page.getByText("Occurrence additions and exceptions", { exact: true }).click()
		await page.getByRole("button", { name: "Restore original occurrence", exact: true }).click()
		const updated = page.waitForResponse(
			(response) =>
				response.request().method() === "PATCH" && response.url().endsWith(`/api/events/${created.id}`),
		)
		await page.getByRole("button", { name: "Save series", exact: true }).click()
		expect((await updated).ok()).toBe(true)
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		await expect
			.poll(() => page.locator(".calendar-agenda-main").filter({ hasText: "Hidden series" }).count())
			.toBe(1)
	})
	it("authors an additional inclusion rule and merges overlapping dates once", async () => {
		const start = new Date()
		start.setDate(start.getDate() + 20)
		start.setHours(10, 0, 0, 0)
		const end = new Date(start.getTime() + 3600000)
		await page.goto(`${baseURL}/app/calendar`)
		await page.getByRole("button", { name: "New", exact: true }).click()
		expect(await page.getByLabel("Time zone", { exact: true }).count()).toBe(0)
		await page.getByLabel(/^Title/).fill("Union schedule")
		await page.getByRole("textbox", { name: /^Starts/ }).fill(dateTimeInput(start))
		await page.getByLabel(/^Ends/).fill(dateTimeInput(end))
		await page.getByRole("combobox", { name: "Repeat", exact: true }).click()
		await page.getByRole("option", { name: "Weekly", exact: true }).click()
		await page.getByRole("combobox", { name: "Repeat ends", exact: true }).click()
		await page.getByRole("option", { name: "After occurrences", exact: true }).click()
		await page.getByLabel(/^Occurrences/).fill("2")
		await page.getByText("Occurrence additions and exceptions", { exact: true }).click()
		await page.getByRole("button", { name: "Add inclusion rule", exact: true }).click()
		await page.getByRole("combobox", { name: "Additional recurrence rule", exact: true }).click()
		await page.getByRole("option", { name: "Daily", exact: true }).click()
		await page.getByRole("combobox", { name: "Repeat ends", exact: true }).last().click()
		await page.getByRole("option", { name: "After occurrences", exact: true }).click()
		await page
			.getByLabel(/^Occurrences/)
			.last()
			.fill("2")
		const saved = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/api/events"))
		await page.getByRole("button", { name: "Add", exact: true }).click()
		const response = await saved
		expect(response.status()).toBe(201)
		const created = (await response.json()) as CalendarEvent
		expect(created.inclusionRules).toEqual([{ "@type": "RecurrenceRule", frequency: "daily", count: 2 }])
		const calendar = (await (
			await context.request.get(
				`${baseURL}/api/calendar?from=${start.getTime() - 86400000}&to=${start.getTime() + 10 * 86400000}`,
			)
		).json()) as { entries: CalendarEntry[] }
		const occurrences = calendar.entries.filter((row) => row.kind === "event" && row.sourceId === created.id)
		expect(occurrences).toHaveLength(3)
		expect(new Set(occurrences.map((row) => row.startEpochMs)).size).toBe(3)
	})
	it("displays the application clock even during the browser timezone's DST gap", async () => {
		const response = await context.request.post(`${baseURL}/api/events`, {
			data: { title: "Athens clock during browser gap", at: "2027-03-14 02:30", duration: "PT1H" },
		})
		expect(response.status()).toBe(201)
		await page.goto(`${baseURL}/app/calendar`)
		const event = page.locator(".calendar-agenda-event").filter({ hasText: "Athens clock during browser gap" })
		await event.waitFor({ state: "visible" })
		expect(await event.innerText()).toContain("02:30")
	})
})
