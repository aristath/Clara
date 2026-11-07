/* global document, window */
import { nativeFixture } from "./native-fixture.mjs"
import assert from "node:assert/strict"
import { mkdtemp, rm, mkdir } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { resolve, join } from "node:path"
import { tmpdir } from "node:os"
const root = resolve(import.meta.dirname, "../../..")
const fixture = await nativeFixture(),
	listen = "127.0.0.1:" + fixture.port
const directory = await mkdtemp(join(tmpdir(), "clara-native-todos-"))
const now = Date.parse("2026-11-04T12:00:00Z")
const store = (request) => {
	const response = JSON.parse(
		execFileSync(resolve(root, ".bin/test-todos"), [], {
			input:
				JSON.stringify({
					id: 1,
					request: {
						domain: "todos",
						directory,
						calendarConfig: resolve(root, "data/calendar.json"),
						now,
						...request,
					},
				}) + "\n",
			encoding: "utf8",
		}),
	).reply
	if (response.error) throw Error(response.error)
	return response.value
}
const calendar = (event) => {
	const { id: _, ...result } = JSON.parse(
		execFileSync(resolve(root, ".bin/calendar"), [resolve(root, "data/calendar.json")], {
			input: JSON.stringify({ operation: "normalizeEvent", event: { id: 0, ...event } }),
			encoding: "utf8",
		}),
	)
	return result
}
const create = (input) => store({ op: "create", input })
const prerequisite = create({ title: "Prepare project", sortOrder: 1024 })
create({ title: "Send proposal", sortOrder: 2048, dependencyIds: [prerequisite.id] })
const independent = create({
	title: "Studio review",
	description: "Camera checklist",
	priority: "urgent",
	tags: ["studio", "secondary"],
	metadata: { provider: { uid: "keep-me" }, reminderMinutesBefore: 17 },
	sortOrder: 3072,
	dueAt: { year: 2026, month: 11, day: 6, hour: 14, minute: 5, second: 37, timeZone: "Asia/Tokyo" },
})
const other = create({ title: "Buy groceries", sortOrder: 4096 })
const recurring = create({
	title: "Daily walk",
	dueAt: { year: 2026, month: 11, day: 5, hour: 9, minute: 0 },
	recurrence: { frequency: "daily", count: 4 },
	sortOrder: 5120,
})
const deleted = create({ title: "Delete this todo", sortOrder: 6144 })
create({ title: "Finished task", done: true, sortOrder: 7168 })
const archivedDependency = create({ title: "Archived prerequisite", archived: true, sortOrder: 8192 })
create({ title: "Waiting on archive", dependencyIds: [archivedDependency.id], sortOrder: 9216 })
create({ title: "Archived camera", archived: true, sortOrder: 10240 })
create({ title: "Archived receipt", archived: true, sortOrder: 11264 })
const browser = fixture.browser
const writes = [],
	reads = [],
	sockets = [],
	errors = []
let page
let holdCursor = false,
	releaseCursor,
	capturedCursor
let delayCreate = false,
	createConflict = false,
	captureCreate,
	releaseCreate,
	finishDelayedCreate
let profile = "fixture",
	partial = false,
	readFailure = false,
	loseCreate = false,
	losePatch = false,
	failAfterCreate = false,
	holdRead = false,
	releaseRead,
	capturedRead
try {
	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
		hasTouch: true,
		timezoneId: "America/New_York",
	})
	page = await context.newPage()
	page.setDefaultTimeout(10000)
	page.setDefaultNavigationTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
	})
	await page.clock.setFixedTime(new Date(now))
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		sockets.push(socket)
		socket.send(JSON.stringify({ type: "hello", instance: "todo-fixture" }))
	})
	await page.route("**/api/**", async (route) => {
		const req = route.request(),
			url = new URL(req.url()),
			path = url.pathname,
			method = req.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: profile, users: [] })
		if (path === "/api/sessions") return json([])
		if (path === "/api/settings") return json({ mcpServers: [], defaultModel: "fixture" })
		if (path === "/api/system/metrics")
			return json({ sampledAt: now, subconsciousActive: false, gpus: [], ram: { loadPercent: 10 } })
		if (path === "/api/calendar/normalize") {
			try {
				return json(calendar(req.postDataJSON()))
			} catch (error) {
				return json({ message: String(error) }, 400)
			}
		}
		if (path === "/api/todos" && method === "GET") {
			reads.push(url.search)
			if (readFailure) return json({ message: "Todo read interrupted" }, 503)
			if (profile !== "fixture") return json({ todos: [], related: [], warnings: [], nextCursor: null })
			const options = {
				archived:
					url.searchParams.get("archived") === "all" ? "all" : url.searchParams.get("archived") === "true",
				limit: 2,
				cursor: url.searchParams.get("cursor") || undefined,
				query: url.searchParams.get("q") || undefined,
				displayQuery: url.searchParams.get("display_q") || undefined,
			}
			if (holdCursor && options.archived === false && options.cursor) {
				holdCursor = false
				await new Promise((resolve) => {
					releaseCursor = resolve
					capturedCursor()
				})
			}
			const result = store({ op: "page", options }),
				related = new Map(),
				pending = result.items.flatMap((todo) => todo.dependencyIds),
				seen = new Set(result.items.map((todo) => todo.id))
			while (pending.length) {
				const id = pending.pop()
				if (seen.has(id)) continue
				seen.add(id)
				const todo = store({ op: "get", id })
				if (todo) {
					related.set(id, todo)
					pending.push(...todo.dependencyIds)
				}
			}
			const body = {
				todos: partial ? result.items.filter((todo) => todo.id !== independent.id) : result.items,
				related: [...related.values()],
				nextCursor: result.nextCursor,
				warnings: partial ? ["Fixture record unavailable"] : [],
			}
			if (holdRead) {
				holdRead = false
				await new Promise((resolve) => {
					releaseRead = resolve
					capturedRead?.()
				})
			}
			return json(body)
		}
		if (path === "/api/todos" && method === "POST") {
			const input = req.postDataJSON()
			writes.push({ method, input })
			if (delayCreate) {
				delayCreate = false
				await new Promise((resolve) => {
					releaseCreate = resolve
					captureCreate()
				})
				const todo = create(input)
				await json(todo, 201).catch(() => {})
				finishDelayedCreate()
				return
			}
			try {
				if (createConflict) {
					createConflict = false
					create({ ...input, title: "Earlier saved fields" })
					return json({ message: "Todo create requestId was already used for different input" }, 400)
				}
				const todo = create(input)
				if (loseCreate) {
					loseCreate = false
					if (failAfterCreate) readFailure = true
					return json({ message: "Create response lost" }, 503)
				}
				return json(todo, 201)
			} catch (error) {
				return json({ message: error.message }, 400)
			}
		}
		const match = /^\/api\/todos\/(\d+)$/.exec(path)
		if (match) {
			const id = Number(match[1])
			writes.push({ method, id, ...(method === "PATCH" ? { input: req.postDataJSON() } : {}) })
			try {
				if (method === "DELETE") {
					if (!store({ op: "delete", id })) return json({ message: "Todo not found" }, 404)
					return json({ ok: true })
				}
				const todo = store({ op: "update", id, patch: req.postDataJSON() })
				if (!todo) return json({ message: "Todo not found" }, 404)
				if (losePatch) {
					losePatch = false
					return json({ message: "Update response lost" }, 503)
				}
				return json(todo)
			} catch (error) {
				return json({ message: error.message }, 400)
			}
		}
		return json([])
	})
	const sheet = page.locator(".todo-sheet"),
		list = page.locator(".todo-list")
	const row = (title) =>
		list.locator(".native-todo").filter({ has: page.getByRole("button", { name: "Edit " + title, exact: true }) })
	const options = async (name) => {
		await page.getByRole("button", { name: "Todo options", exact: true }).click()
		await sheet.getByRole("button", { name, exact: true }).click()
	}
	const close = () => sheet.getByRole("button", { name: "Close todo dialog", exact: true }).click()
	const reset = () =>
		sockets.at(-1).send(
			JSON.stringify({
				type: "reset",
				id: "activity",
				instance: "todo-fixture",
				cursor: 0,
				reason: "restart",
			}),
		)
	await page.goto("http://" + listen + "/todos")
	await row("Buy groceries").waitFor()
	assert.ok(
		reads.some((query) => query.includes("cursor=")),
		"all active pages are loaded for the dependency graph",
	)
	assert.equal(
		reads.some((query) => query.includes("archived=true")),
		false,
		"archive bodies remain lazy",
	)
	assert.equal(
		await row("Send proposal")
			.getByRole("button", { name: "Complete Send proposal. Blocked until Prepare project", exact: true })
			.isDisabled(),
		true,
	)
	await row("Waiting on archive").getByText("Blocked until Archived prerequisite", { exact: true }).waitFor()
	// Nest through the same dependency and ordering functions as the predecessor.
	const move = row("Studio review").getByRole("button", { name: "Move Studio review", exact: true })
	const dragAnnouncement = page.locator(".todo-sr[role=status]")
	await move.focus()
	await move.press("Space")
	await move.press("ArrowUp")
	assert.match(await dragAnnouncement.innerText(), /^Moving Studio review over Send proposal\. Position 2 of \d+\.$/)
	await move.press("ArrowRight")
	await move.press("Space")
	await row("Studio review").getByText("Blocked until Prepare project", { exact: true }).waitFor()
	assert.ok(store({ op: "get", id: independent.id }).dependencyIds.includes(prerequisite.id))
	// Wait for the preceding save's canonical refresh before the next gesture.
	await page.waitForFunction(() => !document.querySelector(".todo-options").disabled)
	// Ready tasks cannot cross into a different blocker group during a normal drag.
	const beforeBadDrop = writes.length,
		grip = await row("Buy groceries")
			.getByRole("button", { name: "Move Buy groceries", exact: true })
			.boundingBox(),
		target = await row("Send proposal")
			.getByRole("button", { name: "Move Send proposal", exact: true })
			.boundingBox()
	await page.mouse.move(grip.x + 22, grip.y + 22)
	await page.mouse.down()
	await page.mouse.move(target.x + 22, target.y + 22, { steps: 5 })
	await dragAnnouncement
		.filter({ hasText: /^Moving Buy groceries over Send proposal\. Position \d+ of \d+\.$/ })
		.waitFor()
	await page.mouse.up()
	await page.getByText("Blocked todos stay below todos that are ready", { exact: true }).waitFor()
	assert.equal(writes.length, beforeBadDrop)
	await row("Prepare project").getByRole("button", { name: "Complete Prepare project", exact: true }).click()
	await row("Send proposal").getByRole("button", { name: "Complete Send proposal", exact: true }).waitFor()
	// Preserve imported metadata, priority, and second precision in the editor.
	await row("Studio review").getByRole("button", { name: "Edit Studio review", exact: true }).click()
	assert.equal(await sheet.getByLabel("Priority", { exact: true }).inputValue(), "urgent")
	assert.equal(
		await sheet.getByLabel("Time", { exact: true }).inputValue(),
		`${String(independent.dueAt.hour).padStart(2, "0")}:05:37`,
	)
	assert.equal(await sheet.getByLabel("Reminder", { exact: true }).inputValue(), "17")
	await sheet.getByLabel("Details", { exact: true }).fill("Edited camera checklist")
	losePatch = true
	const beforeEdit = writes.length
	await sheet.getByRole("button", { name: "Save", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(writes.length, beforeEdit + 1)
	assert.deepEqual(store({ op: "get", id: independent.id }).metadata.provider, { uid: "keep-me" })
	assert.deepEqual(store({ op: "get", id: independent.id }).dueAt, independent.dueAt)
	// Search includes the old display fields, and never opens archived bodies eagerly.
	await page.getByRole("searchbox", { name: "Search todos", exact: true }).fill("camera checklist")
	await row("Studio review").waitFor()
	assert.equal(await list.locator(".native-todo").count(), 1)
	await page.getByRole("searchbox", { name: "Search todos", exact: true }).fill("")
	await page.getByRole("tab", { name: "Completed", exact: true }).click()
	await row("Finished task").waitFor()
	await page.getByRole("tab", { name: "Archived", exact: true }).click()
	await row("Archived camera").waitFor()
	assert.equal(await row("Archived receipt").count(), 0)
	await page.getByRole("button", { name: "Load more archived todos", exact: true }).click()
	await row("Archived receipt").waitFor()
	const searchedArchive = page.waitForResponse(
		(response) => new URL(response.url()).searchParams.get("display_q") === "receipt",
	)
	await page.getByRole("searchbox", { name: "Search todos", exact: true }).fill("receipt")
	await searchedArchive
	await row("Archived receipt").waitFor()
	await page.getByRole("button", { name: "Load more archived todos", exact: true }).waitFor({ state: "hidden" })
	assert.ok(reads.some((query) => query.includes("display_q=receipt")))
	await row("Archived receipt").getByRole("button", { name: "Actions for Archived receipt", exact: true }).click()
	await sheet.getByRole("button", { name: "Restore", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	await page.getByRole("searchbox", { name: "Search todos", exact: true }).fill("")
	await page.getByRole("tab", { name: "Open", exact: true }).click()
	await row("Archived receipt").waitFor()
	// Completing a recurring todo after a lost response creates exactly one successor.
	losePatch = true
	const beforeComplete = writes.length
	await row("Daily walk").getByRole("button", { name: "Complete Daily walk", exact: true }).click()
	await list.locator(`[data-todo-id="${recurring.id}"]`).waitFor({ state: "hidden" })
	await page.waitForFunction(() => !document.querySelector(".todo-options").disabled)
	assert.equal(writes.length, beforeComplete + 1)
	const successor = store({ op: "successor", id: recurring.id })
	assert.ok(successor)
	assert.equal(successor.recurrenceParentId, recurring.id)
	assert.equal(
		store({ op: "query", options: { archived: "all" } }).filter((todo) => todo.recurrenceParentId === recurring.id)
			.length,
		1,
	)
	// Persist a normal pointer reorder and cancel a keyboard move without writing.
	const cancelMove = row("Buy groceries").getByRole("button", { name: "Move Buy groceries", exact: true })
	const beforeCancel = writes.length
	await cancelMove.press("Space")
	await cancelMove.press("ArrowDown")
	await cancelMove.press("Escape")
	assert.equal(writes.length, beforeCancel)
	const previousOrder = store({ op: "get", id: other.id }).sortOrder
	await cancelMove.click({ trial: true })
	const dragFrom = await cancelMove.boundingBox()
	const dragTo = await row("Delete this todo")
		.getByRole("button", { name: "Move Delete this todo", exact: true })
		.boundingBox()
	const reorderedResponse = page.waitForResponse(
		(response) =>
			response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/todos/${other.id}`,
	)
	void reorderedResponse.catch(() => undefined)
	await page.mouse.move(dragFrom.x + 22, dragFrom.y + 22)
	await page.mouse.down()
	await page.mouse.move(dragTo.x + 22, dragTo.y + 22, { steps: 5 })
	await list.locator(`[data-todo-id="${deleted.id}"].drop-target`).waitFor()
	await page.mouse.up()
	try {
		assert.equal((await reorderedResponse).status(), 200)
	} catch (error) {
		console.error(
			"Reorder diagnostic",
			await page
				.locator(".todos-page")
				.evaluate((element) => {
					const state = window.Alpine.$data(element)
					return {
						drag: state.drag,
						notice: state.notice,
						error: state.error,
						panelError: state.panelError,
						busy: state.busy,
						rows: state.rows.map((row) => ({
							id: row.todo.id,
							title: row.todo.title,
							sortOrder: row.todo.sortOrder,
							parent: row.activeParentId,
						})),
					}
				})
				.catch(() => null),
			writes.slice(-3),
		)
		throw error
	}
	await page.getByRole("button", { name: "Todo options", exact: true }).waitFor()
	await page.waitForFunction(() => !document.querySelector(".todo-options").disabled)
	assert.notEqual(store({ op: "get", id: other.id }).sortOrder, previousOrder)
	// Reload an uncertain create; the request marker identifies the accepted effect.
	await options("New todo")
	await sheet.getByLabel("Title", { exact: true }).fill("Retained new todo")
	await sheet.getByLabel("Tags", { exact: true }).fill("home, home, phone")
	await sheet.getByLabel("Due date", { exact: true }).fill("2026-11-08")
	await sheet.getByLabel("Time", { exact: true }).fill("09:30")
	await sheet.getByLabel("Reminder", { exact: true }).selectOption("10")
	await sheet.getByLabel("Repeat", { exact: true }).selectOption("monthly")
	await sheet.getByLabel("Repeat ends", { exact: true }).selectOption("until")
	await sheet.getByLabel("Repeat through", { exact: true }).fill("2027-12-31T09:30")
	loseCreate = true
	failAfterCreate = true
	const beforeCreate = writes.length
	await sheet.getByRole("button", { name: "Save", exact: true }).click()
	await sheet.getByText("Create response lost", { exact: true }).waitFor()
	await page.reload()
	await page.getByRole("button", { name: "Check saved changes", exact: true }).waitFor()
	readFailure = false
	await page.reload()
	await row("Retained new todo").waitFor()
	await page.getByRole("button", { name: "Check saved changes", exact: true }).waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Continue todo draft", exact: true }).waitFor({ state: "hidden" })
	assert.equal(writes.length, beforeCreate + 1)
	const retained = store({ op: "query", options: { archived: "all" } }).filter(
		(todo) => todo.title === "Retained new todo",
	)
	assert.equal(retained.length, 1)
	assert.deepEqual(retained[0].tags, ["home", "phone"])
	assert.equal(retained[0].recurrence.until, "2027-12-31T09:30:00")
	// Drafts survive reset, partial reads retain healthy rows, and old profile reads are ignored.
	await options("New todo")
	await sheet.getByLabel("Title", { exact: true }).fill("Unsent draft")
	store({ op: "update", id: other.id, patch: { title: "Changed on another device" } })
	reset()
	await row("Changed on another device").waitFor()
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "Unsent draft")
	await close()
	partial = true
	reset()
	await page.getByText("Some todos are temporarily unavailable.", { exact: false }).waitFor()
	await row("Studio review").waitFor()
	partial = false
	holdRead = true
	const captured = new Promise((resolve) => {
		capturedRead = resolve
	})
	const inflight = page
		.evaluate(async () => {
			const { default: Alpine } = await import("/vendor/alpine.min.js")
			await Alpine.$data(document.querySelector(".todos-page")).loadActive()
		})
		.catch((error) => {
			if (!error.message.includes("Execution context was destroyed")) throw error
		})
	await captured
	profile = "other"
	reset()
	await page.getByText("Nothing waiting", { exact: true }).waitFor()
	releaseRead()
	await inflight
	assert.equal(await row("Studio review").count(), 0)
	assert.equal(await page.getByRole("button", { name: "Continue todo draft", exact: true }).count(), 0)
	profile = "fixture"
	await page.reload()
	await page.getByRole("button", { name: "Continue todo draft", exact: true }).click()
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "Unsent draft")
	await sheet.getByRole("button", { name: "Discard draft", exact: true }).click()
	await row("Delete this todo").getByRole("button", { name: "Actions for Delete this todo", exact: true }).click()
	await sheet.locator(".todo-menu").getByRole("button", { name: "Delete", exact: true }).click()
	await sheet.getByRole("button", { name: "Cancel", exact: true }).click()
	assert.ok(store({ op: "get", id: deleted.id }))
	await sheet.getByRole("heading", { name: "Delete this todo", exact: true }).waitFor()
	await sheet.locator(".todo-menu").getByRole("button", { name: "Delete", exact: true }).click()
	await sheet.locator("[x-show=\"panel === 'delete'\"]").getByRole("button", { name: "Delete", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(store({ op: "get", id: deleted.id }), null)
	await page.setViewportSize({ width: 320, height: 740 })
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
	await options("New todo")
	const box = await sheet.boundingBox()
	assert.ok(Math.abs(box.width - 320) < 2 && box.y + box.height <= 741)
	await mkdir("/tmp/clara-todos", { recursive: true })
	await page.screenshot({ path: "/tmp/clara-todos/mobile-editor.png" })
	await close()
	await page.setViewportSize({ width: 1280, height: 1000 })
	await page.screenshot({ path: "/tmp/clara-todos/desktop-list.png" })

	// A server may finish an aborted request after the browser reloads and retries.
	await options("New todo")
	await sheet.getByLabel("Title", { exact: true }).fill("Delayed create")
	delayCreate = true
	const capturedCreate = new Promise((resolve) => (captureCreate = resolve))
	const completedCreate = new Promise((resolve) => (finishDelayedCreate = resolve))
	await sheet.getByRole("button", { name: "Save", exact: true }).click()
	await capturedCreate
	// Old journals did not carry the API's explicit requestId. Their marker
	// must still be upgraded to the same stable identity when retrying.
	await page.evaluate(() => {
		const key = "clara-ui-todos:fixture",
			journal = JSON.parse(sessionStorage.getItem(key))
		delete journal.pendingWrite.input.requestId
		sessionStorage.setItem(key, JSON.stringify(journal))
	})
	await page.reload()
	await page.getByRole("button", { name: "Check saved changes", exact: true }).click()
	await sheet.getByRole("button", { name: "Check saved changes", exact: true }).click()
	await sheet
		.getByText("No matching saved change was found. Your draft is retained; you can try again.", { exact: true })
		.waitFor()
	await sheet.getByRole("button", { name: "Save", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	releaseCreate()
	await completedCreate
	assert.equal(
		store({ op: "query", options: { archived: "all" } }).filter((todo) => todo.title === "Delayed create").length,
		1,
	)

	// A conflicting earlier create must not erase the user's newer form fields.
	await options("New todo")
	await sheet.getByLabel("Title", { exact: true }).fill("Newer retained fields")
	createConflict = true
	await sheet.getByRole("button", { name: "Save", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Continue todo draft", exact: true }).click()
	assert.equal(await sheet.getByLabel("Title", { exact: true }).inputValue(), "Newer retained fields")
	await sheet.getByRole("button", { name: "Save", exact: true }).click()
	await sheet.waitFor({ state: "hidden" })
	assert.equal(
		store({ op: "query", options: { archived: "all" } }).filter((todo) =>
			["Earlier saved fields", "Newer retained fields"].includes(todo.title),
		).length,
		1,
	)

	// Refreshes must reconcile archived copies and related dependency copies.
	await page.getByRole("tab", { name: "Archived", exact: true }).click()
	await row("Archived camera").waitFor()
	store({ op: "update", id: archivedDependency.id, patch: { archived: false, done: true } })
	await page.getByRole("tab", { name: "Open", exact: true }).click()
	await options("Refresh todos")
	await row("Waiting on archive").getByRole("button", { name: "Complete Waiting on archive", exact: true }).waitFor()
	assert.equal(
		await row("Waiting on archive")
			.getByRole("button", { name: "Complete Waiting on archive", exact: true })
			.isEnabled(),
		true,
	)
	// Capture an older archive response, then let a newer active read finish first.
	holdRead = true
	const archiveCaptured = new Promise((resolve) => (capturedRead = resolve))
	const oldArchive = page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		await Alpine.$data(document.querySelector(".todos-page")).loadArchive()
	})
	await archiveCaptured
	store({ op: "update", id: archivedDependency.id, patch: { done: false } })
	await options("Refresh todos")
	await row("Waiting on archive").getByText("Blocked until Archived prerequisite", { exact: true }).waitFor()
	releaseRead()
	await oldArchive
	assert.equal(
		await row("Waiting on archive")
			.getByRole("button", {
				name: "Complete Waiting on archive. Blocked until Archived prerequisite",
				exact: true,
			})
			.isDisabled(),
		true,
	)

	// An older active request can read a newer dependency on a later page.
	store({ op: "update", id: archivedDependency.id, patch: { archived: true, done: false } })
	holdCursor = true
	const cursorCaptured = new Promise((resolve) => (capturedCursor = resolve))
	const paginatedActive = page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		await Alpine.$data(document.querySelector(".todos-page")).loadActive()
	})
	await cursorCaptured
	await page.getByRole("tab", { name: "Archived", exact: true }).click()
	await row("Archived camera").waitFor()
	await page.getByRole("tab", { name: "Open", exact: true }).click()
	store({ op: "update", id: archivedDependency.id, patch: { done: true }, now: now + 1000 })
	releaseCursor()
	await paginatedActive
	assert.equal(
		await row("Waiting on archive")
			.getByRole("button", { name: "Complete Waiting on archive", exact: true })
			.isEnabled(),
		true,
	)

	// Dragging at either screen edge scrolls a long phone list, then stops on drop/cancel.
	create({ title: "Scroll first", sortOrder: -10000 })
	for (let i = 0; i < 30; i++) create({ title: "Scroll task " + i, sortOrder: 15000 + i * 1024 })
	await options("Refresh todos")
	const scrollGrip = row("Scroll first").getByRole("button", { name: "Move Scroll first", exact: true })
	// Keyboard destinations stay visible above the fixed status strip without moving focus.
	const keyboardWrites = writes.length
	for (const viewport of [
		{ width: 390, height: 844 },
		{ width: 1280, height: 900 },
	]) {
		await page.setViewportSize(viewport)
		await page.evaluate(() => window.scrollTo(0, 0))
		await scrollGrip.focus()
		await page.keyboard.press("Space")
		for (let i = 0; i < 20; i++) {
			await page.keyboard.press("ArrowDown")
			const title = await list.locator(".drop-target .todo-title > span").innerText()
			assert.ok(
				(await dragAnnouncement.innerText()).startsWith("Moving Scroll first over " + title + ". Position "),
			)
		}
		await page.waitForFunction(() => {
			const target = document.querySelector(".drop-target")?.getBoundingClientRect(),
				bar = document.querySelector(".clara-systembar").getBoundingClientRect()
			return window.scrollY > 0 && target?.top >= 0 && target.bottom <= bar.top
		})
		assert.equal(await scrollGrip.evaluate((element) => element === document.activeElement), true)
		const keyboardLower = await page.evaluate(() => window.scrollY)
		for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowUp")
		await page.waitForFunction((previous) => {
			const grip = document.activeElement.getBoundingClientRect()
			return window.scrollY < previous && grip.top >= 0 && grip.bottom <= window.innerHeight
		}, keyboardLower)
		assert.equal(await scrollGrip.evaluate((element) => element === document.activeElement), true)
		assert.match(
			await dragAnnouncement.innerText(),
			/^Moving Scroll first over Scroll first\. Position 1 of \d+\.$/,
		)
		await page.keyboard.press("Escape")
		assert.equal(await dragAnnouncement.innerText(), "Move cancelled.")
		assert.equal(await list.locator(".drop-target").count(), 0)
		assert.equal(writes.length, keyboardWrites)
	}
	await page.setViewportSize({ width: 390, height: 844 })
	await page.evaluate(() => window.scrollTo(0, 0))
	const start = await scrollGrip.boundingBox()
	await page.mouse.move(start.x + 22, start.y + 22)
	await page.mouse.down()
	await page.mouse.move(start.x + 22, 780, { steps: 10 })
	await page.waitForFunction(() => window.scrollY > 120)
	const lower = await page.evaluate(() => window.scrollY)
	await page.mouse.move(start.x + 22, 10, { steps: 5 })
	await page.waitForFunction((previous) => window.scrollY < previous - 60, lower)
	await page.evaluate(() => window.dispatchEvent(new window.PointerEvent("pointercancel", { bubbles: true })))
	await page.mouse.up()
	const cancelledAt = await page.evaluate(() => window.scrollY)
	await page.waitForTimeout(150)
	assert.equal(await page.evaluate(() => window.scrollY), cancelledAt)
	await scrollGrip.scrollIntoViewIfNeeded()
	const restart = await scrollGrip.boundingBox()
	await page.mouse.move(restart.x + 22, restart.y + 22)
	await page.mouse.down()
	await page.mouse.move(restart.x + 22, 780, { steps: 10 })
	await page.waitForFunction((previous) => window.scrollY > previous + 60, cancelledAt)
	await page.mouse.up()
	await page.waitForFunction(() => !document.querySelector(".todo-options").disabled)
	const droppedAt = await page.evaluate(() => window.scrollY)
	await page.waitForTimeout(150)
	assert.equal(await page.evaluate(() => window.scrollY), droppedAt)

	// The status strip must not freeze the target while the list scrolls beneath it.
	await scrollGrip.evaluate((element) => element.scrollIntoView({ block: "center" }))
	const footerGrip = await scrollGrip.boundingBox()
	await page.mouse.move(footerGrip.x + 22, footerGrip.y + 22)
	await page.mouse.down()

	await page.mouse.move(footerGrip.x + 22, 835, { steps: 10 })
	await list.locator(".drop-target").waitFor()
	const footerBefore = await page.evaluate(() => ({
		target: document.querySelector(".drop-target").dataset.todoId,
		scroll: window.scrollY,
	}))
	await page.waitForFunction((previous) => window.scrollY > previous + 160, footerBefore.scroll)
	assert.notEqual(await list.locator(".drop-target").getAttribute("data-todo-id"), footerBefore.target)
	assert.equal(
		await page.evaluate(
			(x) => document.elementFromPoint(x, 835).closest(".clara-systembar") !== null,
			footerGrip.x + 22,
		),
		true,
	)
	const targetInView = await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		const state = Alpine.$data(document.querySelector(".todos-page")),
			target = document.querySelector(`[data-todo-id="${state.drag.over}"]`).getBoundingClientRect()
		return target.bottom > 0 && target.top < document.querySelector(".clara-systembar").getBoundingClientRect().top
	})
	assert.equal(targetInView, true)
	const footerId = store({ op: "query", options: { query: "Scroll first" } })[0].id
	const footerDrop = page.waitForResponse(
		(response) =>
			response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/todos/${footerId}`,
	)
	await page.mouse.up()
	assert.equal((await footerDrop).status(), 200)
	await page.waitForFunction(() => !document.querySelector(".todo-options").disabled)

	// Exercise real touch pointer events as well as mouse dragging.
	await scrollGrip.evaluate((element) => element.scrollIntoView({ block: "center" }))
	const touchGrip = await scrollGrip.boundingBox(),
		touchStart = await page.evaluate(() => window.scrollY)
	const cdp = await context.newCDPSession(page)
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [{ x: touchGrip.x + 22, y: touchGrip.y + 22 }],
	})
	await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: touchGrip.x + 22, y: 835 }] })
	await page.waitForFunction((previous) => window.scrollY > previous + 60, touchStart)
	await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] })
	const touchCancelled = await page.evaluate(() => window.scrollY)
	await page.waitForTimeout(150)
	assert.equal(await page.evaluate(() => window.scrollY), touchCancelled)
	await cdp.detach()

	assert.deepEqual(errors, [])
	console.log(
		"PASS: active pagination and lazy archive; dependency hierarchy and archived blockers; keyboard nesting, keyboard/pointer target announcements and pointer drop guards; completion and recurring successor recovery; metadata and clock precision; archive/restore and literal search; canonical lost-create recovery and overlapping POST idempotency; fresh dependency snapshots across archive/read races and later-page updates; bidirectional keyboard and phone drag scrolling, fixed-strip drop targets, focus, touch and cancellation; profile/draft isolation; partial-read retention; live resets; delete confirmation; mobile layout.",
	)
} catch (error) {
	if (page)
		console.error(
			await page
				.evaluate(async () => {
					const { default: Alpine } = await import("/vendor/alpine.min.js")
					const state = Alpine.$data(document.querySelector(".todos-page"))
					return {
						profile: state.profile,
						busy: state.busy,
						panel: state.panel,
						pending: state.pendingWrite,
						error: state.error,
						notice: state.notice,
						panelError: state.panelError,
						dialogOpen: document.querySelector(".todo-sheet").open,
					}
				})
				.catch(() => "Page unavailable"),
		)
	throw error
} finally {
	await fixture.close()
	await rm(directory, { recursive: true, force: true })
}
