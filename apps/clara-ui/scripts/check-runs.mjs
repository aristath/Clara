/* global document, innerWidth, window */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = []
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
	})
	await page.clock.install()
	let profile = "user-1",
		failList = false,
		failDetail = false,
		failStop = false,
		loseRetry = false,
		holdDetail = false,
		reads = 0,
		eventText = "First event",
		switchOnWrite = false
	let held = Promise.withResolvers(),
		release = Promise.withResolvers()
	const rows = [
		{
			id: "pb-old",
			kind: "playbook",
			refId: "daily",
			title: "Daily research",
			status: "error",
			updatedAt: 1700000000000,
			error: "Fixture failure",
			summary: "Current step: fetch",
		},
		{
			id: "chat-live",
			kind: "chat",
			refId: "conversation",
			title: "Chat in progress",
			status: "running",
			updatedAt: 1700000000100,
		},
		{
			id: "pb-live",
			kind: "playbook",
			refId: "daily",
			title: "Newer playbook",
			status: "running",
			updatedAt: 1700000000200,
		},
		{ id: "chat-done", kind: "chat", title: "Finished chat", status: "done", createdAt: null },
	]
	const details = (id) => ({
		run: { ...rows.find((run) => run.id === id) },
		inputs: id === "pb-old" ? { symbol: "AIR.EU", entities: ["one"], enabled: false } : undefined,
		reasoningEffort: id === "pb-old" ? "thorough" : undefined,
		events:
			id === "pb-old"
				? [
						{ id: 1, eventType: "text", createdAt: 1700000000010, payload: eventText },
						{
							id: 2,
							eventType: "result",
							createdAt: 1700000000020,
							payload: { output: "Captured output" },
						},
						{ id: 3, eventType: "data", createdAt: 1700000000030, payload: { nested: { retained: true } } },
					]
				: [],
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		socket.send(JSON.stringify({ type: "hello", instance: "runs-fixture" }))
		socket.onMessage((raw) => {
			const request = JSON.parse(raw.toString())
			if (request.type !== "subscribe" || request.channel !== "playbook") return
			socket.send(
				JSON.stringify({
					type: "subscribed",
					id: request.id,
					metadata: { runId: "retry-1", assistantMessageId: null, originalAssistantMessageId: null },
				}),
			)
			socket.send(JSON.stringify({ type: "data", id: request.id, seq: 1, data: 'data: {"type":"done"}\n\n' }))
			socket.send(JSON.stringify({ type: "end", id: request.id, seq: 2 }))
		})
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({
				authenticated: !!profile,
				activeUserId: profile,
				users: profile ? [{ id: profile, label: profile }] : [],
			})
		if (method !== "GET" && switchOnWrite) {
			profile = "user-2"
			switchOnWrite = false
		}
		if (request.headers()["x-clara-expected-user"] && request.headers()["x-clara-expected-user"] !== profile)
			return json({ message: "Profile changed. Refresh this page before continuing." }, 409)
		if (method !== "GET")
			writes.push({ path, query: url.search, method, body: request.postData() ? request.postDataJSON() : null })
		if (path === "/api/runs") {
			assert.equal(url.searchParams.get("limit"), "80")
			reads++
			return failList ? json({ message: "History unavailable" }, 503) : json(profile === "user-1" ? rows : [])
		}
		if (path.startsWith("/api/runs/")) {
			assert.equal(url.searchParams.get("limit"), "200")
			const result = details(decodeURIComponent(path.split("/").at(-1)))
			if (holdDetail) {
				holdDetail = false
				held.resolve()
				await release.promise
			}
			return failDetail
				? json({ message: "Details unavailable" }, failDetail === true ? 503 : failDetail)
				: json(result)
		}
		if (path === "/api/chat" && method === "DELETE") {
			if (failStop) return json({ message: "Stop unavailable" }, 503)
			rows.find((run) => run.id === url.searchParams.get("runId")).status = "cancelled"
			return route.fulfill({ status: 204 })
		}
		if (path === "/api/playbooks/daily/run") {
			if (method === "DELETE") {
				if (failStop) return json({ message: "Stop unavailable" }, 503)
				const run = rows.find((run) => run.id === url.searchParams.get("runId"))
				if (!run || run.status !== "running") return route.fulfill({ status: 404 })
				run.status = "cancelled"
				return route.fulfill({ status: 204 })
			}
			if (method === "GET") return json({ playbookRunId: null })
			rows.unshift({
				id: "retry-" + writes.length,
				kind: "playbook",
				refId: "daily",
				title: "Retried research",
				status: "running",
				updatedAt: Date.now(),
			})
			return loseRetry ? json({ message: "Start reply interrupted" }, 503) : json({ playbookRunId: "retry-1" })
		}
		return json([])
	})
	await page.goto(`http://127.0.0.1:${port}/runs`)
	const history = page.getByRole("navigation", { name: "Recent runs", exact: true }),
		region = page.getByRole("region", { name: "Run details", exact: true })
	const row = (name) => history.getByRole("button", { name, exact: false })
	const options = async (action) => {
		await page.getByRole("button", { name: "Run options", exact: true }).click()
		await page.getByRole("dialog").getByRole("button", { name: action, exact: true }).click()
	}
	await region.getByRole("heading", { name: "Daily research", exact: true }).waitFor()
	await region.getByText("First event", { exact: true }).waitFor()
	assert.equal(await region.getByText("Captured output", { exact: true }).isVisible(), true)
	assert.ok((await region.getByLabel("Run inputs", { exact: true }).textContent()).includes("AIR.EU"))
	assert.ok((await region.getByLabel("Run events", { exact: true }).textContent()).includes('"retained": true'))
	assert.equal(await row("Daily research").getAttribute("aria-current"), "true")
	// Lists/details poll independently and retain healthy data on read failures.
	const before = reads
	await page.clock.runFor(5001)
	assert.ok(reads > before)
	failDetail = true
	await options("Refresh runs")
	await region.getByText("Details unavailable", { exact: true }).waitFor()
	assert.equal(await region.getByText("First event", { exact: true }).isVisible(), true)
	failDetail = false
	await region.getByRole("button", { name: "Retry details", exact: true }).click()
	await region.getByText("Details unavailable", { exact: true }).waitFor({ state: "hidden" })
	failList = true
	await options("Refresh runs")
	await page.getByText("History unavailable", { exact: true }).waitFor()
	assert.equal(await row("Daily research").isVisible(), true)
	failList = false
	await page.getByRole("button", { name: "Retry runs", exact: true }).click()
	await page.getByText("History unavailable", { exact: true }).waitFor({ state: "hidden" })
	// A stale detail response cannot undo a newer selection.
	holdDetail = true
	await options("Refresh runs")
	await held.promise
	await row("Finished chat").click()
	await region.getByRole("heading", { name: "Finished chat", exact: true }).waitFor()
	release.resolve()
	await region.getByText("No events recorded.", { exact: true }).waitFor()
	// A slower earlier response for the same run cannot replace newer events.
	held = Promise.withResolvers()
	release = Promise.withResolvers()
	holdDetail = true
	await row("Daily research").click()
	await held.promise
	eventText = "Fresh event"
	await options("Refresh runs")
	await region.getByText("Fresh event", { exact: true }).waitFor()
	const staleResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/runs/pb-old")
	release.resolve()
	await (await staleResponse).finished()
	await page.clock.runFor(50)
	assert.equal(await region.getByText("Fresh event", { exact: true }).isVisible(), true)
	eventText = "First event"
	await options("Refresh runs")
	await region.getByText("First event", { exact: true }).waitFor()
	await row("Finished chat").click()
	await region.getByRole("heading", { name: "Finished chat", exact: true }).waitFor()
	await page.getByRole("button", { name: "Run options", exact: true }).click()
	assert.equal(
		await page.getByRole("dialog").getByRole("button", { name: "Retry run", exact: true }).isVisible(),
		false,
	)
	await page.keyboard.press("Escape")
	assert.equal(
		await page
			.getByRole("button", { name: "Run options", exact: true })
			.evaluate((el) => el === document.activeElement),
		true,
	)
	// Chat and playbook stop calls target their exact run IDs; failed Stop stays actionable.
	await row("Chat in progress").click()
	failStop = true
	await options("Stop run")
	await page.getByRole("dialog").getByText("Stop unavailable", { exact: true }).waitFor()
	assert.equal(rows.find((run) => run.id === "chat-live").status, "running")
	failStop = false
	await page.getByRole("dialog").getByRole("button", { name: "Stop run", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.equal(rows.find((run) => run.id === "chat-live").status, "cancelled")
	await row("Newer playbook").click()
	await options("Stop run")
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.equal(writes.at(-1).query, "?runId=pb-live")
	assert.equal(rows.find((run) => run.id === "pb-live").status, "cancelled")
	// Retry carries the original typed inputs/reasoning and leaves backend work alive.
	await row("Daily research").click()
	await region.getByText("First event", { exact: true }).waitFor()
	await options("Retry run")
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.deepEqual(writes.findLast((write) => write.method === "POST").body, {
		inputs: { symbol: "AIR.EU", entities: ["one"], enabled: false },
		reasoning_effort: "thorough",
	})
	assert.equal(rows[0].status, "running")
	// Lost replies retain the intent without an automatic second start, including reload.
	loseRetry = true
	await options("Retry run")
	await page.getByRole("dialog").getByText("Retry not confirmed.", { exact: false }).waitFor()
	const posts = writes.filter((write) => write.method === "POST").length
	await page.reload()
	await row("Retried research").first().waitFor()
	assert.equal(writes.filter((write) => write.method === "POST").length, posts)
	await row("Daily research").click()
	await region.getByText("First event", { exact: true }).waitFor()
	page.once("dialog", (dialog) => dialog.dismiss())
	await options("Retry run")
	assert.equal(writes.filter((write) => write.method === "POST").length, posts)
	failDetail = 404
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("dialog").getByRole("button", { name: "Retry run", exact: true }).click()
	await page.getByRole("dialog").getByText("Details unavailable", { exact: false }).waitFor()
	assert.equal(await page.evaluate(() => !!sessionStorage.getItem("clara-ui-runs-retry:user-1")), true)
	assert.equal(writes.filter((write) => write.method === "POST").length, posts)
	failDetail = false
	await page.getByRole("dialog").getByRole("button", { name: "Clear retry notice", exact: true }).click()
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-runs-retry:user-1")), null)
	assert.equal(writes.filter((write) => write.method === "POST").length, posts)
	// A profile switch between check and mutation is rejected before any write.
	await row("Chat in progress").click()
	rows.find((run) => run.id === "chat-live").status = "running"
	await options("Refresh runs")
	switchOnWrite = true
	const writesBefore = writes.length
	await options("Stop run")
	await page.getByText("No runs recorded yet.", { exact: true }).waitFor()
	assert.equal(writes.length, writesBefore)
	assert.equal(await region.getByText("First event", { exact: true }).isVisible(), false)
	profile = "user-1"
	await page.reload()
	await history.waitFor()
	await row("Daily research").click()
	await region.getByText("First event", { exact: true }).waitFor()
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
		assert.equal(
			await history
				.getByRole("button")
				.evaluateAll((rows) => rows.every((row) => row.scrollHeight <= row.clientHeight + 1)),
			true,
			"Run rows must retain their date/reference lines",
		)
	}
	await page.screenshot({ path: "/tmp/clara-native-runs-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-runs-phone.png" })
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.getByRole("button", { name: "Sign in", exact: true }).waitFor()
	assert.equal(await history.isVisible(), false)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: native run history/details/events and 5-second polling, stale/failed-read retention, exact chat/playbook stop, failed-stop recovery, typed retry inputs/reasoning, uncertain starts without replay, profile races/signout, keyboard dialog and 320/390/1280px layouts.",
	)
} finally {
	await fixture.close()
}
