/* global document, window */
import { chromium } from "playwright-core"
import assert from "node:assert/strict"
import { readFile, mkdir } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
const root = resolve(import.meta.dirname, "../../..")
const { listen } = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"))
const engine = (request) =>
	JSON.parse(
		execFileSync(resolve(root, ".bin/calendar"), [resolve(root, "data/calendar.json")], {
			input: JSON.stringify(request),
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
		}),
	)
const preview = (input) => {
	let duration = input.duration || "PT0S"
	if (input.endAt)
		duration = engine({
			operation: "durationBetween",
			from: input.at,
			to: input.endAt,
			allDay: input.allDay === true,
		}).duration
	return engine({
		operation: "bounds",
		events: [{ id: 0, title: "Preview", at: input.at, duration, allDay: input.allDay === true }],
	})[0]
}
const at = (day, hour = 10, month = 11) => ({ year: 2026, month, day, hour, minute: 0, timeZone: "Europe/Athens" })
const series = {
	id: 7,
	title: "Weekly planning",
	description: "Review the week",
	allDay: false,
	at: at(5),
	duration: "PT1H",
	metadata: {
		location: "Studio",
		reminderMinutesBefore: 15,
		calendarSync: { calendar: "main", uid: "provider-event", etag: "keep-me" },
		androidCalendar: { reminders: [{ minutes: 15 }, { minutes: 60 }] },
	},
	recurrence: { "@type": "RecurrenceRule", frequency: "weekly", count: 6, byDay: [{ "@type": "NDay", day: "th" }] },
	exceptions: [{ originalStart: 1 }],
}
const allDay = {
	id: 8,
	title: "Two-day visit",
	description: "An inclusive all-day range",
	allDay: true,
	at: at(13, 0),
	duration: "P2D",
	metadata: {},
	recurrence: null,
}
const pastSource = {
	id: 9,
	title: "Past appointment",
	description: "",
	allDay: false,
	at: at(30, 10, 10),
	duration: "PT1H",
	metadata: {},
	recurrence: null,
}
const dormant = {
	...structuredClone(series),
	id: 10,
	title: "Hidden series",
	exceptions: [{ originalStart: preview({ at: at(5), duration: "PT1H" }).startEpochMs }],
}
const imported = {
	...structuredClone(series),
	id: 11,
	title: "Imported meeting",
	at: { ...at(9), timeZone: "America/Los_Angeles" },
	duration: "PT1H30M",
	exceptions: [],
}
let stored = new Map([series, allDay, pastSource, dormant, imported].map((event) => [event.id, structuredClone(event)]))
const entry = (source, anchor = source.at) => {
	const bounds = preview({ ...source, at: anchor })
	return {
		...source,
		...bounds,
		id: "event:" + source.id + ":" + bounds.startEpochMs,
		kind: "event",
		sourceId: source.id,
		originalStartEpochMs: bounds.startEpochMs,
		seriesAt: source.at,
		recurring: !!source.recurrence,
		done: false,
		blocked: false,
		tags: [],
		priority: null,
	}
}
const todo = {
	...entry({ ...allDay, id: 12, title: "Renew passport", at: at(6, 0), duration: "PT0S" }),
	id: "todo:12",
	kind: "todo",
	sourceId: 12,
	blocked: false,
	priority: "high",
	done: false,
	tags: ["admin"],
}
const blocked = {
	...todo,
	id: "todo:13",
	sourceId: 13,
	title: "Blocked errand",
	at: at(14, 0),
	endAt: at(15, 0),
	blocked: true,
}
const originalStart = preview({ at: at(12), duration: "PT1H" }).startEpochMs
const creates = [],
	patches = [],
	deletes = [],
	todoWrites = [],
	reads = [],
	syncs = []
let warnings = false,
	readFailure = false,
	createFailure = false,
	loseCreate = false,
	loseCreateRead = false,
	losePatch = false,
	patchFailure = false,
	eventsUnavailable = false,
	failSync = true,
	profile = "fixture",
	holdRead = false,
	releaseRead,
	readCaptured,
	holdPreviews = false,
	previewFailure = false,
	previewCaptured,
	normalizeUnavailable = false,
	syncLabel = "Main calendar",
	holdEvents = false,
	releaseEvents,
	eventsCaptured
function projection() {
	const rows = [structuredClone(todo), structuredClone(blocked)]
	const source = stored.get(7)
	if (source) {
		const change = (source.exceptions || []).find((e) => e.originalStart === originalStart)
		if (!change || change.replacement) {
			const row = entry(
				change?.replacement ? { ...source, ...change.replacement, id: source.id } : source,
				change?.replacement?.at || at(12),
			)
			row.originalStartEpochMs = originalStart
			row.recurring = true
			row.isException = !!change
			if (!warnings) rows.push(row)
		}
	}
	for (const source of stored.values())
		if (source.id !== 7 && source.id !== 10 && source.at.year !== undefined) rows.push(entry(source))
	return rows
}
const browser = await chromium.launch({ headless: true })
try {
	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
		timezoneId: "America/New_York",
		locale: "en-GB",
	})
	const page = await context.newPage(),
		sockets = [],
		errors = []
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error("UI error:", error.message)
	})
	await page.clock.setFixedTime(new Date("2026-11-04T12:00:00Z"))
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		sockets.push(socket)
		socket.send(JSON.stringify({ type: "hello", instance: "calendar-fixture" }))
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method()
		const json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: profile, users: [] })
		if (path === "/api/sessions") return json([])
		if (path === "/api/settings") return json({ defaultModel: "fixture", mcpServers: [] })
		if (path === "/api/system/metrics")
			return json({ sampledAt: Date.now(), subconsciousActive: false, gpus: [], ram: { loadPercent: 10 } })
		if (path === "/api/calendar/sync") {
			if (method === "POST") {
				syncs.push(1)
				if (failSync) return json({ message: "Calendar provider offline" }, 503)
			}
			return json({
				running: false,
				lastAttemptAt: 1,
				lastSuccessAt: method === "POST" ? Date.now() : null,
				errors: method === "POST" ? [] : ["Provider needs a sync"],
				calendars: [
					{ uid: "main", name: syncLabel },
					{ uid: "work", name: "Work calendar" },
				],
			})
		}
		if (path === "/api/calendar/normalize") {
			if (normalizeUnavailable) return json({ message: "Normalization temporarily unavailable" }, 503)
			try {
				const { id: _, ...event } = engine({
					operation: "normalizeEvent",
					event: { id: 0, ...request.postDataJSON() },
				})
				return json(event)
			} catch (error) {
				return json({ message: JSON.parse(String(error.stderr)).error }, 400)
			}
		}
		if (path === "/api/calendar/preview") {
			const input = request.postDataJSON()
			if (!Object.hasOwn(input, "duration") && !Object.hasOwn(input, "allDay")) {
				if (holdPreviews) await new Promise((release) => previewCaptured(release))
				if (previewFailure) return json({ message: "Occurrence date unavailable" }, 503)
			}
			try {
				return json(preview(input))
			} catch (error) {
				return json({ message: JSON.parse(String(error.stderr)).error }, 400)
			}
		}
		if (path === "/api/calendar") {
			reads.push(url.search)
			if (readFailure) return json({ message: "Calendar read interrupted" }, 503)
			const rows = profile === "fixture" ? projection() : []
			const body = {
				entries: url.searchParams.has("cursor") ? rows.slice(1) : rows.slice(0, 2),
				timeZone: "Europe/Athens",
				nextCursor: url.searchParams.has("cursor") ? null : "next",
				warnings: warnings ? ["Fixture source unavailable"] : [],
			}
			if (holdRead) {
				holdRead = false
				await new Promise((resolve) => {
					releaseRead = resolve
					readCaptured?.()
				})
			}
			return json(body)
		}
		if (path === "/api/events") {
			if (method === "GET") {
				if (eventsUnavailable) return json({ message: "Events temporarily unavailable" }, 503)
				const body = {
					events: [...stored.values()].map((event) => engine({ operation: "normalizeEvent", event })),
					warnings: [],
				}
				if (holdEvents) {
					holdEvents = false
					await new Promise((resolve) => {
						releaseEvents = resolve
						eventsCaptured?.()
					})
				}
				return json(body)
			}
			const input = request.postDataJSON()
			creates.push(structuredClone(input))
			if (createFailure) return json({ message: "Event write interrupted" }, 503)
			const id = 100 + creates.length
			try {
				const event = engine({ operation: "normalizeEvent", event: { id, ...input } })
				stored.set(id, event)
				if (loseCreate) {
					loseCreate = false
					eventsUnavailable = loseCreateRead
					return json({ message: "Response lost after saving" }, 503)
				}
				return json(event, 201)
			} catch (error) {
				return json({ message: JSON.parse(String(error.stderr)).error }, 400)
			}
		}
		const match = /^\/api\/events\/(\d+)$/.exec(path)
		if (match) {
			const id = Number(match[1]),
				source = stored.get(id)
			if (!source) return json({ message: "Event not found" }, 404)
			if (method === "DELETE") {
				deletes.push(id)
				stored.delete(id)
				return json({ ok: true })
			}
			if (method === "PATCH") {
				const input = request.postDataJSON()
				patches.push({ id, input: structuredClone(input) })
				if (patchFailure) return json({ message: "Update interrupted before saving" }, 503)
				stored.set(id, engine({ operation: "normalizeEvent", event: { ...source, ...input } }))
				if (losePatch) {
					losePatch = false
					return json({ message: "Patch response lost" }, 503)
				}
				return json(stored.get(id))
			}
			return json(engine({ operation: "normalizeEvent", event: source }))
		}
		if (path === "/api/todos/12" && method === "PATCH") {
			const input = request.postDataJSON()
			todoWrites.push(input)
			Object.assign(todo, input)
			return json(todo)
		}
		if (path === "/api/todos") return json({ todos: [todo, blocked], nextCursor: null })
		return json([])
	})
	const sheet = page.locator(".calendar-sheet")
	const options = async (name) => {
		await page.getByRole("button", { name: "Calendar options", exact: true }).click()
		await sheet.getByRole("button", { name, exact: true }).click()
	}
	const close = () => sheet.getByRole("button", { name: "Close calendar dialog", exact: true }).click()
	const refresh = () =>
		page.evaluate(async () => {
			const { default: Alpine } = await import("/vendor/alpine.min.js")
			await Alpine.$data(document.querySelector(".calendar-page")).loadCalendar()
		})
	const resetLive = () =>
		sockets.at(-1).send(
			JSON.stringify({
				type: "reset",
				id: "activity",
				instance: "calendar-fixture",
				cursor: 0,
				reason: "restart",
			}),
		)
	const agenda = page.locator(".calendar-agenda").first()
	await page.goto("http://" + listen + "/calendar")
	await agenda.getByText("Renew passport", { exact: true }).waitFor()
	await page.getByRole("button", { name: "Load more occurrences", exact: true }).click()
	await agenda.getByText("Weekly planning", { exact: true }).waitFor()
	assert.equal(await agenda.getByText("Renew passport", { exact: true }).count(), 1)
	assert.ok(reads.some((query) => query.includes("cursor=next")))
	assert.equal(await agenda.getByText("high", { exact: true }).count(), 0)
	await page.getByRole("button", { name: "Complete Renew passport", exact: true }).click()
	await page.getByRole("button", { name: "Reopen Renew passport", exact: true }).waitFor()
	assert.deepEqual(todoWrites, [{ done: true }])
	assert.equal(await page.getByRole("button", { name: "Complete Blocked errand", exact: true }).isDisabled(), true)
	await page.getByRole("button", { name: "Show 1 past item", exact: true }).click()
	await page.getByText("Past appointment", { exact: true }).waitFor()
	await page.getByRole("button", { name: "Hide past items", exact: true }).click()
	warnings = true
	await refresh()
	await page.getByText("Some calendar data is temporarily unavailable.", { exact: false }).waitFor()
	await agenda.getByText("Weekly planning", { exact: true }).waitFor()
	warnings = false
	readFailure = true
	resetLive()
	await page.getByRole("alert").filter({ hasText: "Calendar read interrupted" }).waitFor()
	await agenda.getByText("Weekly planning", { exact: true }).waitFor()
	readFailure = false
	await page.getByRole("button", { name: "Retry calendar", exact: true }).click()
	await page.getByRole("alert").filter({ hasText: "Calendar read interrupted" }).waitFor({ state: "hidden" })
	await options("Sync calendars")
	await sheet.getByText("Calendar provider offline", { exact: true }).waitFor()
	failSync = false
	await sheet.getByRole("button", { name: "Sync calendars", exact: true }).click()
	await sheet.getByText("Synced", { exact: false }).waitFor()
	assert.equal(syncs.length, 2)
	await close()
	await options("New event")
	await sheet.getByLabel("Title", { exact: true }).fill("Keep draft through reconnect")
	stored.get(7).title = "Updated while disconnected"
	syncLabel = "Recovered calendar"
	resetLive()
	await agenda.getByText("Updated while disconnected", { exact: true }).waitFor()
	await sheet
		.getByLabel("Calendar", { exact: true })
		.locator("option")
		.filter({ hasText: "Recovered calendar" })
		.waitFor({ state: "attached" })
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "Keep draft through reconnect")
	assert.equal(await sheet.getByRole("button", { name: "Add", exact: true }).isEnabled(), true)
	await sheet.getByRole("button", { name: "Discard draft", exact: true }).click()
	await options("Manage events")
	await sheet.getByRole("button", { name: "Hidden series", exact: true }).waitFor()
	eventsUnavailable = true
	resetLive()
	await sheet.getByText("Events temporarily unavailable", { exact: true }).waitFor()
	await sheet.getByRole("button", { name: "Hidden series", exact: true }).waitFor()
	eventsUnavailable = false
	holdEvents = true
	const oldEventsCaptured = new Promise((resolve) => {
		eventsCaptured = resolve
	})
	const oldEventsRead = page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		await Alpine.$data(document.querySelector(".calendar-page")).loadStoredEvents()
	})
	await oldEventsCaptured
	stored.get(10).title = "Hidden series refreshed"
	resetLive()
	await sheet.getByRole("button", { name: "Hidden series refreshed", exact: true }).waitFor()
	releaseEvents()
	await oldEventsRead
	await sheet.getByRole("button", { name: "Hidden series refreshed", exact: true }).waitFor()
	assert.equal(await sheet.getByRole("heading", { name: "Manage events", exact: true }).count(), 1)
	await close()
	const previousSockets = sockets.length
	stored.get(7).title = "Updated on socket reconnect"
	sockets.at(-1).close({ code: 1001, reason: "Calendar reconnect test" })
	const reconnectDeadline = Date.now() + 5000
	while (sockets.length === previousSockets && Date.now() < reconnectDeadline) await page.waitForTimeout(10)
	assert.ok(sockets.length > previousSockets, "calendar owns a reconnecting live subscription")
	await agenda.getByText("Updated on socket reconnect", { exact: true }).waitFor()
	stored.get(7).title = series.title
	stored.get(10).title = dormant.title
	syncLabel = "Main calendar"
	resetLive()
	await agenda.getByText("Weekly planning", { exact: true }).waitFor()
	assert.equal(syncs.length, 2, "live recovery only reads sync status")
	assert.equal(
		creates.length + patches.length + deletes.length + todoWrites.length,
		1,
		"live recovery must not dispatch event writes",
	)
	await agenda.getByText("Weekly planning", { exact: true }).click()
	await page.getByRole("dialog", { name: "Edit series", exact: true }).waitFor()
	assert.equal(await sheet.getByLabel("Starts", { exact: true }).inputValue(), "2026-11-05T10:00")
	assert.equal(await sheet.getByLabel("Calendar", { exact: true }).isDisabled(), true)
	losePatch = true
	await sheet.getByRole("button", { name: "Save series", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.deepEqual(patches.at(-1).input.metadata, series.metadata)
	assert.deepEqual(patches.at(-1).input.recurrence, series.recurrence)
	assert.equal(patches.length, 1, "a lost update response is recovered without repeating the write")
	// Failed removals must not be mistaken for accepted writes. Successful retries
	// round-trip the real engine's omitted arrays, null replacements and rule defaults.
	for (const field of ["count", "until", "byDay", "nthOfPeriod"]) {
		const rule = {
			"@type": "RecurrenceRule",
			frequency: "monthly",
			interval: 1,
			...(field === "count"
				? { count: 6 }
				: field === "until"
					? { until: "2026-12-01T10:00" }
					: {
							byDay: [
								{ "@type": "NDay", day: "th", ...(field === "nthOfPeriod" ? { nthOfPeriod: 1 } : {}) },
							],
						}),
		}
		stored.set(7, { ...structuredClone(series), recurrence: rule })
		await refresh()
		await agenda.getByText("Weekly planning", { exact: true }).click()
		if (["count", "until"].includes(field))
			await sheet.getByLabel("Repeat ends", { exact: true }).selectOption("forever")
		else {
			const advanced = sheet
				.locator("details")
				.filter({ has: page.locator("summary", { hasText: "Advanced recurrence" }) })
				.first()
			if ((await advanced.getAttribute("open")) === null) await advanced.locator("summary").click()
			if (field === "byDay") await sheet.getByRole("button", { name: "Remove weekday", exact: true }).click()
			else await sheet.getByLabel("Nth weekday (optional)", { exact: true }).fill("")
		}
		patchFailure = true
		await sheet.getByRole("button", { name: "Save series", exact: true }).click()
		await sheet.getByText("Save not confirmed. Your changes are retained.", { exact: true }).waitFor()
		assert.deepEqual(stored.get(7).recurrence, rule, field + " removal was not applied")
		await sheet.getByRole("button", { name: "Check saved changes", exact: true }).click()
		await sheet.getByText("No matching saved change was found.", { exact: false }).waitFor()
		patchFailure = false
		losePatch = true
		const before = patches.length
		await sheet.getByRole("button", { name: "Save series", exact: true }).click()
		await sheet.waitFor({ state: "hidden" })
		assert.equal(patches.length, before + 1, field + " removal recovers without another write")
	}
	stored.set(7, { ...structuredClone(series), exceptions: [{ originalStart: 1 }, { originalStart: 2 }] })
	await refresh()
	await agenda.getByText("Weekly planning", { exact: true }).click()
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	const originals = sheet.getByLabel("Original occurrence", { exact: true })
	const holdOriginal = async (index, value) => {
		const captured = new Promise((resolve) => {
			previewCaptured = resolve
		})
		await originals.nth(index).fill(value)
		await originals.nth(index).press("Tab")
		return { release: await captured }
	}
	holdPreviews = true
	const stale = await holdOriginal(0, "2026-11-13T10:00")
	const latest = await holdOriginal(0, "2026-11-14T10:00")
	const independent = await holdOriginal(1, "2026-11-15T10:00")
	const beforePreviews = patches.length
	await sheet.getByRole("button", { name: "Save series", exact: true }).click()
	assert.equal(await sheet.getByRole("button", { name: "Save series", exact: true }).isDisabled(), true)
	assert.equal(patches.length, beforePreviews)
	stale.release()
	independent.release()
	assert.equal(patches.length, beforePreviews)
	holdPreviews = false
	latest.release()
	await sheet.waitFor({ state: "hidden" })
	assert.deepEqual(patches.at(-1).input.exceptions, [
		{ originalStart: preview({ at: at(14) }).startEpochMs },
		{ originalStart: preview({ at: at(15) }).startEpochMs },
	])
	// An invalid/unavailable date never submits the previous instant, even after reload.
	await agenda.getByText("Weekly planning", { exact: true }).click()
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	previewFailure = true
	await originals.first().fill("2026-11-16T10:00")
	await originals.first().press("Tab")
	await sheet.getByText("Occurrence date unavailable", { exact: true }).waitFor()
	const beforeFailure = patches.length
	await sheet.getByRole("button", { name: "Save series", exact: true }).click()
	await page.waitForFunction(
		() => !document.querySelector(".calendar-sheet button[type=submit]").matches(":disabled"),
	)
	assert.equal(patches.length, beforeFailure)
	await page.reload()
	await page.getByRole("button", { name: "Continue event draft", exact: true }).click()
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	assert.equal(await originals.first().inputValue(), "2026-11-16T10:00")
	await sheet.getByText("Occurrence date unavailable", { exact: true }).waitFor()
	previewFailure = false
	await sheet.getByRole("button", { name: "Save series", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(patches.at(-1).input.exceptions[0].originalStart, preview({ at: at(16) }).startEpochMs)
	await page.getByRole("button", { name: "Load more occurrences", exact: true }).click()
	await agenda.getByText("Weekly planning", { exact: true }).waitFor()
	// Adding a row also records the draft before its preview finishes.
	stored.set(7, { ...structuredClone(series), exceptions: [] })
	await refresh()
	await agenda.getByText("Weekly planning", { exact: true }).click()
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	holdPreviews = true
	const added = new Promise((resolve) => {
		previewCaptured = resolve
	})
	await sheet.getByRole("button", { name: "Add occurrence change", exact: true }).click()
	const releaseAdded = await added
	const beforeAdd = patches.length
	await sheet.getByRole("button", { name: "Save series", exact: true }).click()
	assert.equal(patches.length, beforeAdd)
	holdPreviews = false
	releaseAdded()
	await sheet.waitFor({ state: "hidden" })
	assert.deepEqual(patches.at(-1).input.exceptions, [{ originalStart: preview({ at: at(5) }).startEpochMs }])
	stored.set(7, structuredClone(series))
	await refresh()
	await page.getByRole("button", { name: "Actions for Weekly planning", exact: true }).click()
	await sheet.getByRole("button", { name: "Edit this occurrence", exact: true }).click()
	await page.getByRole("dialog", { name: "Edit occurrence", exact: true }).waitFor()
	await sheet.getByLabel("Starts", { exact: true }).fill("2026-11-16T10:00")
	await sheet.getByRole("button", { name: "Save occurrence", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	const exceptions = patches.at(-1).input.exceptions
	assert.deepEqual(exceptions[0], { originalStart: 1 })
	assert.equal(exceptions[1].originalStart, originalStart)
	assert.equal(exceptions[1].replacement.at.day, 16)
	assert.equal(exceptions[1].replacement.recurrence, null)
	patchFailure = true
	await page.getByRole("button", { name: "Actions for Weekly planning", exact: true }).click()
	await sheet.getByRole("button", { name: "Cancel this occurrence", exact: true }).click()
	await sheet.getByText("Save not confirmed. Your changes are retained.", { exact: true }).waitFor()
	assert.ok(stored.get(7).exceptions.find((exception) => exception.originalStart === originalStart).replacement)
	await sheet.getByRole("button", { name: "Check saved changes", exact: true }).click()
	await sheet.getByText("No matching saved change was found.", { exact: false }).waitFor()
	patchFailure = false
	losePatch = true
	await sheet.getByRole("button", { name: "Cancel this occurrence", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(
		stored.get(7).exceptions.find((exception) => exception.originalStart === originalStart).replacement,
		undefined,
	)
	// Restore the replacement so the following action can verify draft ownership too.
	stored.get(7).exceptions = exceptions
	await refresh()
	await options("New event")
	await sheet.getByLabel("Title", { exact: true }).fill("Keep this unrelated draft")
	await close()
	losePatch = true
	await page.getByRole("button", { name: "Actions for Weekly planning", exact: true }).click()
	await sheet.getByRole("button", { name: "Restore original occurrence", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.deepEqual(patches.at(-1).input.exceptions, [{ originalStart: 1 }])
	await page.getByRole("button", { name: "Continue event draft", exact: true }).click()
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "Keep this unrelated draft")
	await sheet.getByRole("button", { name: "Discard draft", exact: true }).click()
	await page.getByRole("button", { name: "Actions for Weekly planning", exact: true }).click()
	await sheet.getByRole("button", { name: "Cancel this occurrence", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.deepEqual(patches.at(-1).input.exceptions, [{ originalStart: 1 }, { originalStart }])
	await options("Manage events")
	await sheet.getByRole("button", { name: "Hidden series", exact: true }).click()
	await page.getByRole("dialog", { name: "Edit series", exact: true }).waitFor()
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	await sheet.getByRole("button", { name: "Restore original occurrence", exact: true }).click()
	await sheet.getByRole("button", { name: "Save series", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(patches.at(-1).id, 10)
	assert.deepEqual(patches.at(-1).input.exceptions, [])
	await agenda.getByText("Imported meeting", { exact: true }).click()
	await sheet.getByText("This imported series repeats in America/Los_Angeles", { exact: false }).waitFor()
	assert.equal(await sheet.getByLabel("Starts", { exact: true }).inputValue(), "2026-11-09T10:00")
	assert.equal(await sheet.getByLabel("Ends", { exact: true }).inputValue(), "2026-11-09T11:30")
	await sheet.getByRole("button", { name: "Save series", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(patches.at(-1).input.at.timeZone, "America/Los_Angeles")
	assert.deepEqual(patches.at(-1).input.metadata, imported.metadata)
	await agenda.getByText("Two-day visit", { exact: true }).click()
	await sheet.getByLabel("End date", { exact: true }).waitFor()
	assert.equal(await sheet.getByLabel("End date", { exact: true }).inputValue(), "2026-11-14")
	await close()
	await page.getByRole("button", { name: "Actions for Two-day visit", exact: true }).click()
	await sheet.getByRole("button", { name: "Delete event", exact: true }).click()
	await sheet.getByRole("button", { name: "Cancel", exact: true }).click()
	assert.deepEqual(deletes, [])
	await sheet.getByRole("button", { name: "Delete event", exact: true }).click()
	await sheet.getByRole("button", { name: "Delete", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.deepEqual(deletes, [8])
	await options("Manage events")
	await sheet.getByRole("button", { name: "Hidden series", exact: true }).click()
	await sheet.getByRole("button", { name: "Delete", exact: true }).click()
	await sheet.getByText("Delete the entire series?", { exact: true }).waitFor()
	await sheet.getByRole("button", { name: "Delete", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.deepEqual(deletes, [8, 10])
	await options("New event")
	await sheet.getByLabel("Title", { exact: true }).fill("DST boundary")
	await sheet.getByLabel("Starts", { exact: true }).fill("2026-10-25T02:30")
	await sheet.getByLabel("Ends", { exact: true }).fill("2026-10-25T04:30")
	await sheet.getByLabel("Calendar", { exact: true }).selectOption("work")
	createFailure = true
	await sheet.getByRole("button", { name: "Add", exact: true }).click()
	await sheet.getByText("Event write interrupted", { exact: true }).waitFor()
	assert.equal(creates.at(-1).duration, "PT3H")
	assert.equal(creates.at(-1).at.timeZone, "Europe/Athens")
	assert.equal(creates.at(-1).metadata.calendarSync.calendar, "work")
	await page.reload()
	await page.getByRole("button", { name: "Check saved changes", exact: true }).click()
	await sheet.getByRole("button", { name: "Check saved changes", exact: true }).click()
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "DST boundary")
	createFailure = false
	loseCreate = true
	loseCreateRead = true
	await sheet.getByRole("button", { name: "Add", exact: true }).click()
	await sheet.getByText("Response lost after saving", { exact: true }).waitFor()
	eventsUnavailable = false
	await page.reload()
	await page.getByText("Saved.", { exact: true }).waitFor()
	await page.getByRole("button", { name: "Continue event draft", exact: true }).waitFor({ state: "hidden" })
	assert.equal(await page.getByRole("button", { name: "Continue event draft", exact: true }).count(), 0)
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-calendar:fixture")), null)
	assert.equal(creates.length, 2)
	assert.equal([...stored.values()].filter((event) => event.title === "DST boundary").length, 1)
	await options("New event")
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "")
	await sheet.getByLabel("Title", { exact: true }).fill("Birthday")
	await sheet.getByLabel("Birthday without a known year", { exact: true }).check()
	await sheet.getByLabel("Birthday month", { exact: true }).fill("2")
	await sheet.getByLabel("Birthday day", { exact: true }).fill("29")
	await sheet.getByRole("button", { name: "Add", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(Object.hasOwn(creates.at(-1).at, "year"), false)
	assert.equal(creates.at(-1).recurrence.frequency, "yearly")
	await options("New event")
	await sheet.getByLabel("Title", { exact: true }).fill("Advanced schedule")
	await sheet.getByLabel("Repeat", { exact: true }).selectOption("monthly")
	await sheet.getByLabel("Repeat ends", { exact: true }).selectOption("count")
	await sheet.getByLabel("Occurrences", { exact: true }).fill("3")
	await sheet.getByText("Advanced recurrence", { exact: true }).click()
	await sheet.getByLabel("Months", { exact: true }).fill("2, 6, 11")
	await sheet.getByLabel("Days of month", { exact: true }).fill("-1")
	await sheet.getByLabel("Positions in each period", { exact: true }).fill("-1")
	await sheet.getByRole("button", { name: "Add weekday", exact: true }).click()
	await sheet.getByLabel("Weekday", { exact: true }).selectOption("fr")
	await sheet.getByLabel("Nth weekday (optional)", { exact: true }).fill("-1")
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	await sheet.getByRole("button", { name: "Add occurrence", exact: true }).click()
	await sheet.getByRole("button", { name: "Exclude occurrence", exact: true }).click()
	await sheet.getByRole("button", { name: "Add inclusion rule", exact: true }).click()
	await sheet.getByLabel("Additional recurrence rule", { exact: true }).selectOption("daily")
	await sheet.getByRole("button", { name: "Add exclusion rule", exact: true }).click()
	await sheet.getByRole("button", { name: "Add occurrence change", exact: true }).click()
	await sheet.getByLabel("Cancel this occurrence", { exact: true }).uncheck()
	await sheet.getByLabel("Occurrence title", { exact: true }).fill("Moved occurrence")
	await sheet.getByLabel("Occurrence description", { exact: true }).fill("Keep this replacement")
	await sheet.getByLabel("Occurrence duration", { exact: true }).fill("PT2H")
	await sheet.getByRole("button", { name: "Add", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	const advanced = creates.at(-1)
	assert.deepEqual(advanced.recurrence.byMonth, ["2", "6", "11"])
	assert.equal(advanced.recurrence.count, 3)
	assert.deepEqual(advanced.recurrence.byMonthDay, [-1])
	assert.deepEqual(advanced.recurrence.byDay, [{ "@type": "NDay", day: "fr", nthOfPeriod: -1 }])
	assert.equal(advanced.inclusionRules[0].frequency, "daily")
	assert.equal(advanced.additionalDates.length, 1)
	assert.equal(advanced.excludedDates.length, 1)
	assert.equal(advanced.exceptions[0].replacement.description, "Keep this replacement")
	// Equivalent input spellings survive lost POST/PATCH responses without another write.
	loseCreateRead = false
	const configureCanonical = async (kind) => {
		if (kind === "until") {
			await sheet.getByLabel("Repeat", { exact: true }).selectOption("monthly")
			await sheet.getByLabel("Repeat ends", { exact: true }).selectOption("until")
			await sheet.getByLabel("Repeat through", { exact: true }).fill("2027-12-31T10:00")
		} else if (kind === "month") {
			await sheet.getByLabel("Repeat", { exact: true }).selectOption("yearly")
			const summary = sheet.getByText("Advanced recurrence", { exact: true })
			if (!(await summary.evaluate((element) => element.parentElement.open))) await summary.click()
			await sheet.getByLabel("Months", { exact: true }).fill("02")
		} else {
			const summary = sheet.getByText("Occurrence additions and exceptions", { exact: true })
			if (!(await summary.evaluate((element) => element.parentElement.open))) await summary.click()
			if (!(await sheet.getByLabel("Original occurrence", { exact: true }).count())) {
				await sheet.getByRole("button", { name: "Add occurrence change", exact: true }).click()
				await sheet.getByText("Checking occurrence dates…", { exact: true }).waitFor({ state: "hidden" })
			}
			await sheet.getByLabel("Cancel this occurrence", { exact: true }).uncheck()
			await sheet.getByLabel("Occurrence title", { exact: true }).fill(" Moved ")
			await sheet.getByLabel("Occurrence duration", { exact: true }).fill("PT01H")
		}
	}
	for (const [index, kind] of ["until", "month", "replacement"].entries()) {
		const title = "Canonical " + kind
		await options("New event")
		await sheet.getByLabel("Title", { exact: true }).fill(title)
		await configureCanonical(kind)
		const beforeCreate = creates.length
		loseCreate = true
		await sheet.getByRole("button", { name: "Add", exact: true }).click()
		await sheet.waitFor({ state: "hidden" })
		assert.equal(creates.length, beforeCreate + 1)
		assert.equal([...stored.values()].filter((event) => event.title === title).length, 1)
		const canonical = structuredClone(creates.at(-1))
		if (kind === "until") assert.equal(canonical.recurrence.until, "2027-12-31T10:00:00")
		else if (kind === "month") assert.deepEqual(canonical.recurrence.byMonth, ["2"])
		else {
			assert.equal(canonical.exceptions[0].replacement.duration, "PT1H")
			assert.equal(canonical.exceptions[0].replacement.title, "Moved")
		}
		await options("Manage events")
		await sheet.getByRole("button", { name: title, exact: true }).click()
		await configureCanonical(kind)
		await sheet.getByLabel("Description", { exact: true }).fill("Edited after creation")
		const beforePatch = patches.length
		losePatch = true
		await sheet.getByRole("button", { name: "Save series", exact: true }).click()
		await sheet.waitFor({ state: "hidden" })
		assert.equal(patches.length, beforePatch + 1)
		// Simulate an accepted write journal retained by the previous UI version.
		const legacyTitle = "Legacy " + kind
		await options("New event")
		await sheet.getByLabel("Title", { exact: true }).fill(legacyTitle)
		await configureCanonical(kind)
		await close()
		const legacyInput = { ...canonical, title: legacyTitle }
		if (kind === "until") legacyInput.recurrence.until = "2027-12-31T10:00"
		else if (kind === "month") legacyInput.recurrence.byMonth = ["02"]
		else legacyInput.exceptions[0].replacement.duration = "PT01H"
		const before = [...stored.keys()]
		stored.set(900 + index, engine({ operation: "normalizeEvent", event: { id: 900 + index, ...legacyInput } }))
		await page.evaluate(
			({ input, before }) => {
				const key = "clara-ui-calendar:fixture",
					draft = JSON.parse(sessionStorage.getItem(key))
				draft.pendingWrite = { kind: "create", input, before, editorDraft: JSON.stringify(draft.form) }
				sessionStorage.setItem(key, JSON.stringify(draft))
			},
			{ input: legacyInput, before },
		)
		normalizeUnavailable = true
		await page.reload()
		await page.waitForFunction(async () => {
			const { default: Alpine } = await import("/vendor/alpine.min.js")
			return (
				Alpine.$data(document.querySelector(".calendar-page")).panelError ===
				"Normalization temporarily unavailable"
			)
		})
		await page.getByRole("button", { name: "Check saved changes", exact: true }).waitFor()
		const retained = JSON.parse(await page.evaluate(() => sessionStorage.getItem("clara-ui-calendar:fixture")))
		assert.ok(retained.pendingWrite)
		normalizeUnavailable = false
		resetLive()
		await page.getByText("Saved.", { exact: true }).waitFor()
		await page.getByRole("button", { name: "Continue event draft", exact: true }).waitFor({ state: "hidden" })
		assert.equal(creates.length, beforeCreate + 1, "legacy recovery must not POST again")
		assert.equal([...stored.values()].filter((event) => event.title === legacyTitle).length, 1)
		const patch =
			kind === "replacement" ? { exceptions: legacyInput.exceptions } : { recurrence: legacyInput.recurrence }
		await page.evaluate(
			({ id, input }) =>
				sessionStorage.setItem(
					"clara-ui-calendar:fixture",
					JSON.stringify({
						form: null,
						cleanForm: "",
						pendingWrite: { kind: "update", id, input, editorDraft: null },
					}),
				),
			{ id: 900 + index, input: patch },
		)
		await page.reload()
		await page.getByText("Saved.", { exact: true }).waitFor()
		assert.equal(patches.length, beforePatch + 1, "legacy partial update recovery must not PATCH again")
	}
	await options("New event")
	await sheet.getByLabel("Title", { exact: true }).fill("Retain preflight draft")
	normalizeUnavailable = true
	const beforePreflight = creates.length
	await sheet.getByRole("button", { name: "Add", exact: true }).click()
	await sheet.getByText("Normalization temporarily unavailable", { exact: true }).waitFor()
	assert.equal(creates.length, beforePreflight, "normalization failure must not dispatch a write")
	await page.reload()
	normalizeUnavailable = false
	await page.getByRole("button", { name: "Continue event draft", exact: true }).click()
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "Retain preflight draft")
	await sheet.getByRole("button", { name: "Add", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(creates.length, beforePreflight + 1)
	await options("Show dates")
	await sheet.getByLabel("Show from", { exact: true }).fill("2500-01-01")
	await sheet.getByLabel("Show through", { exact: true }).fill("2500-12-31")
	await sheet.getByRole("button", { name: "Show dates", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.ok(reads.some((query) => query.includes("from=2500-01-01") && query.includes("to=2500-12-31")))
	await options("Manage events")
	await sheet.getByRole("button", { name: "Imported meeting", exact: true }).click()
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	holdPreviews = true
	const profilePreview = new Promise((resolve) => {
		previewCaptured = resolve
	})
	await sheet.getByRole("button", { name: "Add occurrence change", exact: true }).click()
	const releaseProfilePreview = await profilePreview
	await close()
	// Delayed old-profile reads and previews cannot repopulate a new profile's calendar.
	holdRead = true
	const captured = new Promise((resolve) => {
		readCaptured = resolve
	})
	const inflight = refresh().catch((error) => {
		if (!error.message.includes("Execution context was destroyed")) throw error
	})
	await captured
	profile = "other"
	resetLive()
	await page.getByText("Your calendar is clear", { exact: true }).waitFor()
	holdPreviews = false
	releaseProfilePreview()
	releaseRead()
	await inflight
	assert.equal(await page.getByText("Renew passport", { exact: true }).count(), 0)
	assert.equal(await page.getByRole("button", { name: "Continue event draft", exact: true }).count(), 0)
	profile = "fixture"
	await page.reload()
	await page.getByText("Renew passport", { exact: true }).waitFor()
	await page.getByRole("button", { name: "Continue event draft", exact: true }).click()
	await sheet.getByText("Occurrence additions and exceptions", { exact: true }).click()
	await sheet.getByText("Checking occurrence dates…", { exact: true }).waitFor({ state: "hidden" })
	assert.equal(await sheet.getByLabel("Original occurrence", { exact: true }).inputValue(), "2026-11-09T10:00")
	await sheet.getByRole("button", { name: "Discard draft", exact: true }).click()
	await page.setViewportSize({ width: 320, height: 740 })
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
	await options("New event")
	const geometry = await sheet.boundingBox()
	assert.ok(Math.abs(geometry.width - 320) < 2)
	assert.ok(geometry.y + geometry.height <= 741)
	await mkdir("/tmp/clara-calendar", { recursive: true })
	await page.screenshot({ path: "/tmp/clara-calendar/mobile-editor.png" })
	await close()
	await page.setViewportSize({ width: 1280, height: 1000 })
	await page.screenshot({ path: "/tmp/clara-calendar/desktop-agenda.png" })
	await page.evaluate(async () => {
		const { live } = await import("/generated/client.min.js")
		window.calendarResetSeen = 0
		window.stopCalendarTestActivity = live.subscribeActivity(() => {})
		window.stopCalendarTestReset = live.subscribeReset(() => window.calendarResetSeen++)
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		document.querySelector(".calendar-page").remove()
		await Alpine.nextTick()
	})
	const readsAfterDestroy = reads.length
	resetLive()
	await page.waitForFunction(() => window.calendarResetSeen > 0)
	await page.waitForTimeout(50)
	assert.equal(reads.length, readsAfterDestroy, "destroyed calendar must unsubscribe from resets")
	await page.evaluate(() => {
		window.stopCalendarTestReset()
		window.stopCalendarTestActivity()
	})
	assert.deepEqual(errors, [])
	console.log(
		"PASS: agenda and deduplicated pagination; dated/blocked todos; partial-read retention; calendar sync and failures; series/occurrence editing, cancel/restore and hidden-series recovery; metadata round trips; Go-backed DST and inclusive end dates; birthdays and advanced recurrence; interrupted-save recovery without duplicate events; canonical lost-response and legacy journal recovery; normalization outages retain drafts; field-removal confirmation; concurrent and failed occurrence previews with reload recovery; live reset/reconnect refreshes agenda and open Manage events without losing drafts or replaying writes; profile isolation, subscription cleanup and mobile layout.",
	)
} finally {
	await browser.close()
}
