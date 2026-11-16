/* global document,window,innerWidth */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		sockets = [],
		requests = []
	let profile = "user-1",
		failAuth = false,
		holdAuth = null,
		failData = true,
		holdData = null
	let data = {
		now: Date.UTC(2026, 10, 5),
		uptimeSeconds: 3661,
		settings: {
			defaultModel: "fixture-model",
			workspace: "/fixture/workspace",
		},
		llm: { ok: true },
		defaultModelCapabilities: {
			contextWindow: 8192,
			multimodal: true,
			tools: true,
		},
		memory: { context: { enabled: false } },
		mcp: {
			ok: true,
			configured: 2,
			connected: [{ name: "Fixture MCP", tools: 3 }],
		},
		disk: { capacity: "91%", available: "9G", mount: "/fixture" },
	}
	await page.addInitScript(() => {
		window.permissionCalls = 0
		window.permissionFail = false
		window.fixtureNotification = class {
			static permission = "default"
			static async requestPermission() {
				window.permissionCalls++
				if (window.permissionFail) throw Error("Permission unavailable")
				this.permission = "granted"
				return "granted"
			}
		}
		Object.defineProperty(window, "Notification", {
			configurable: true,
			writable: true,
			value: window.fixtureNotification,
		})
	})
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.stack)
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		const record = { socket, messages: [], closed: false }
		sockets.push(record)
		socket.onMessage((message) => record.messages.push(JSON.parse(String(message))))
		socket.onClose(() => {
			record.closed = true
			void socket.close()
		})
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			path = new URL(request.url()).pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		requests.push({ path, method: request.method(), profile })
		if (path === "/api/auth/status") {
			const auth = {
				authenticated: !!profile,
				activeUserId: profile,
				users: profile ? [{ id: profile, label: profile }] : [],
			}
			if (holdAuth && request.headers()["x-clara-expected-user"]) {
				const hold = holdAuth
				holdAuth = null
				await new Promise((resolve) => {
					hold.release = resolve
				})
			}
			return failAuth ? json({ message: "Authentication unavailable" }, 503) : json(auth)
		}
		if (path === "/api/diagnostics") {
			if (!profile) return json({ message: "Sign in" }, 401)
			if (request.headers()["x-clara-expected-user"] !== profile)
				return json(
					{
						message: "Profile changed. Refresh Diagnostics before continuing.",
					},
					409,
				)
			const snapshot = structuredClone(data)
			if (holdData) {
				const hold = holdData
				holdData = null
				await new Promise((resolve) => {
					hold.release = resolve
				})
			}
			return failData ? json({ message: "Diagnostics unavailable" }, 503) : json(snapshot)
		}
		return json([])
	})
	const url = `http://127.0.0.1:${port}/diagnostics`
	await page.goto(url)
	const main = page.locator(".diagnostics-page"),
		connection = main.getByRole("status", {
			name: "Activity connection",
			exact: true,
		}),
		options = async (action) => {
			await page.getByRole("button", { name: "Diagnostics options", exact: true }).click()
			await page
				.getByRole("dialog", { name: "Diagnostics options", exact: true })
				.getByRole("button", { name: action, exact: true })
				.click()
		},
		waitFor = async (predicate) => {
			const until = Date.now() + 10000
			while (!predicate()) {
				assert.ok(Date.now() < until, "Fixture condition timed out")
				await new Promise((resolve) => setTimeout(resolve, 10))
			}
		}
	await main.getByRole("alert").filter({ hasText: "Diagnostics unavailable" }).waitFor()
	failData = false
	await page.getByRole("button", { name: "Retry diagnostics", exact: true }).click()
	await main.getByText("fixture-model", { exact: true }).first().waitFor()
	assert.equal(
		await main.getByRole("article", { name: "LLM", exact: true }).locator(".metric-value").textContent(),
		"healthy",
	)
	assert.equal(
		await main.getByRole("article", { name: "MCP", exact: true }).locator(".metric-value").textContent(),
		"1/2",
	)
	assert.equal(
		await main
			.getByRole("article", { name: "Disk", exact: true })
			.locator(".metric-value")
			.getAttribute("data-color"),
		"red",
	)
	await main.getByText("Fixture MCP:3", { exact: true }).waitFor()
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	assert.equal(await page.getByRole("link", { name: "More", exact: true }).getAttribute("href"), "/more")
	await page.keyboard.press("Escape")
	const runtime = main.getByRole("region", {
		name: "Runtime diagnostics",
		exact: true,
	})
	assert.deepEqual(await runtime.locator("dd").allTextContents(), [
		"fixture-model",
		"8192 tokens",
		"yes",
		"yes",
		"/fixture/workspace",
	])
	await main
		.getByRole("region", { name: "Memory diagnostics", exact: true })
		.getByText("off", { exact: true })
		.waitFor()
	await waitFor(() => sockets.length === 1)
	await connection.getByText("connecting", { exact: true }).waitFor()
	let frameSeq = 0
	const send = (record, frame) => record.socket.send(JSON.stringify(frame)),
		activity = (record, seq, type, payload = {}) =>
			send(record, {
				type: "activity",
				id: "activity",
				seq: ++frameSeq,
				event: { seq, type, event: payload, ts: "2026-11-05T10:00:00Z" },
			})
	send(sockets[0], { type: "hello", instance: "diagnostics-fixture" })
	await connection.getByText("live", { exact: true }).waitFor()
	await waitFor(() =>
		sockets[0].messages.some((message) => message.type === "subscribe" && message.channel === "activity"),
	)
	activity(sockets[0], 1, "system.heartbeat")
	await main.getByText(/^heartbeat /).waitFor()
	assert.equal(await main.locator(".activity-row").count(), 0)
	activity(sockets[0], 2, "capability.discovery.completed", {
		scope: "tools",
		runId: "run-fixture",
		name: "Discovery",
		group: "files",
	})
	await main.locator(".activity-row").getByText("Discovery: files", { exact: true }).waitFor()
	assert.deepEqual((await main.locator(".activity-row").first().locator("td").allTextContents()).slice(0, 4), [
		"capability.discovery.completed",
		"tools",
		"run-fixture",
		"Discovery: files",
	])
	for (let seq = 3; seq <= 37; seq++) activity(sockets[0], seq, "fixture.event", { text: `event-${seq}` })
	await main.locator(".activity-row").first().getByText("event-37", { exact: true }).waitFor()
	await page.waitForFunction(() => document.querySelector(".diagnostics-page")._x_dataStack[0].events.length === 30)
	assert.equal(await main.locator(".activity-row").count(), 12)
	assert.equal(await main.locator(".activity-row").last().locator("td").nth(3).textContent(), "event-26")
	activity(sockets[0], 37, "fixture.event", {
		text: "duplicate should not show",
	})
	await waitFor(() => sockets[0].messages.some((message) => message.type === "ack" && message.seq === frameSeq))
	assert.equal(await main.getByText("duplicate should not show", { exact: true }).count(), 0)
	await sockets[0].socket.close({ code: 1001, reason: "Reconnect fixture" })
	await connection.getByText("offline", { exact: true }).waitFor()
	await waitFor(() => sockets.length === 2)
	send(sockets[1], { type: "hello", instance: "diagnostics-fixture" })
	await connection.getByText("live", { exact: true }).waitFor()
	assert.equal(await main.locator(".activity-row").count(), 12)
	await waitFor(() =>
		sockets[1].messages.some(
			(message) => message.type === "subscribe" && message.channel === "activity" && message.after === 37,
		),
	)
	send(sockets[1], {
		type: "reset",
		id: "activity",
		instance: "second-instance",
		cursor: 0,
		reason: "restart",
	})
	await main
		.getByText("No non-heartbeat activity in this browser session yet.", {
			exact: true,
		})
		.waitFor()
	await main.getByText("waiting for heartbeat", { exact: true }).waitFor()
	activity(sockets[1], 1, "new-instance.event", { error: "Fresh instance" })
	await main.getByText("Fresh instance", { exact: true }).waitFor()
	failAuth = true
	activity(sockets[1], 2, "pending-auth.event", {
		text: "Retained while auth unavailable",
	})
	await main.getByRole("alert").filter({ hasText: "Authentication unavailable" }).first().waitFor()
	assert.equal(await main.getByText("Retained while auth unavailable", { exact: true }).count(), 0)
	failAuth = false
	await options("Refresh diagnostics")
	await main.getByText("Retained while auth unavailable", { exact: true }).waitFor()
	const staleActivity = (holdAuth = {})
	activity(sockets[1], 3, "old-instance.event", { text: "Old pending activity must not return" })
	await waitFor(() => !!staleActivity.release)
	await page.waitForFunction(() => document.querySelector(".diagnostics-page")._x_dataStack[0].activityChecking)
	send(sockets[1], { type: "reset", id: "activity", instance: "third-instance", cursor: 0, reason: "expired" })
	activity(sockets[1], 1, "current-instance.event", { text: "Current instance activity" })
	await page.waitForFunction(() =>
		document
			.querySelector(".diagnostics-page")
			._x_dataStack[0].pendingEvents.some((event) => event.type === "current-instance.event"),
	)
	staleActivity.release()
	await main.getByText("Current instance activity", { exact: true }).waitFor()
	assert.equal(await main.getByText("Old pending activity must not return", { exact: true }).count(), 0)
	failAuth = true
	send(sockets[1], { type: "reset", id: "activity", instance: "fourth-instance", cursor: 0, reason: "invalid" })
	await main.getByRole("alert").filter({ hasText: "Authentication unavailable" }).first().waitFor()
	failAuth = false
	await options("Refresh diagnostics")
	await page.waitForFunction(() => !document.querySelector(".diagnostics-page")._x_dataStack[0].loading)
	assert.equal(
		await main.locator('[role="alert"]:visible').filter({ hasText: "Authentication unavailable" }).count(),
		0,
	)
	activity(sockets[1], 1, "fourth-instance.event", { text: "Recovered activity" })
	await main.getByText("Recovered activity", { exact: true }).waitFor()
	await page.evaluate(() => {
		window.permissionFail = true
	})
	await main
		.getByRole("button", {
			name: "Enable notifications permission",
			exact: true,
		})
		.click()
	await main.getByRole("alert").filter({ hasText: "Permission unavailable" }).waitFor()
	await page.evaluate(() => {
		window.permissionFail = false
	})
	await main
		.getByRole("button", {
			name: "Enable notifications permission",
			exact: true,
		})
		.click()
	await main
		.getByRole("region", { name: "Notification diagnostics", exact: true })
		.getByText("granted", { exact: true })
		.waitFor()
	assert.equal(
		await main
			.getByRole("button", {
				name: "Enable notifications permission",
				exact: true,
			})
			.isDisabled(),
		true,
	)
	assert.equal(await page.evaluate(() => window.permissionCalls), 2)
	await page.evaluate(() => {
		window.fixtureNotification.permission = "denied"
		window.dispatchEvent(new Event("focus"))
	})
	await main
		.getByRole("region", { name: "Notification diagnostics", exact: true })
		.getByText("denied", { exact: true })
		.waitFor()
	assert.equal(
		await main.getByRole("button", { name: "Enable notifications permission", exact: true }).isDisabled(),
		true,
	)
	failData = true
	await options("Refresh diagnostics")
	await main.getByRole("alert").filter({ hasText: "Diagnostics unavailable" }).waitFor()
	await main.getByText("Showing the last loaded diagnostics.", { exact: true }).waitFor()
	await main.getByText("Fixture MCP:3", { exact: true }).waitFor()
	failData = false
	data = {
		...data,
		settings: {},
		llm: { ok: false, error: "Model offline" },
		defaultModelCapabilities: {},
		mcp: { ok: false, error: "MCP offline" },
		disk: {},
		memory: { context: { enabled: true } },
	}
	await page.getByRole("button", { name: "Retry diagnostics", exact: true }).click()
	await main.getByText("Model offline", { exact: true }).waitFor()
	await main.getByText("MCP offline", { exact: true }).waitFor()
	assert.deepEqual(await runtime.locator("dd").allTextContents(), ["none", "unknown tokens", "no", "no", "none"])
	assert.equal(
		await main.getByRole("article", { name: "Disk", exact: true }).locator(".metric-value").textContent(),
		"?",
	)
	await page.evaluate(
		() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
	)
	const beforeRefresh = await runtime.boundingBox()
	const stale = (holdData = {})
	await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		void Alpine.$data(document.querySelector(".diagnostics-page")).load()
	})
	await waitFor(() => !!stale.release)
	await page.getByRole("status", { name: "Background activity", exact: true }).waitFor()
	assert.equal((await runtime.boundingBox()).y, beforeRefresh.y, "Refreshing does not shift the report")
	data = {
		...data,
		settings: { defaultModel: "New model", workspace: "/new" },
	}
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main.getByText("New model", { exact: true }).first().waitFor()
	const oldResponse = page.waitForResponse((response) => response.url().endsWith("/api/diagnostics"))
	stale.release()
	await oldResponse
	await page.waitForFunction(() => !document.querySelector(".diagnostics-page")._x_dataStack[0].loading)
	assert.equal(await runtime.locator("dd").first().textContent(), "New model")
	await page.evaluate(() => {
		window.Notification = undefined
		window.dispatchEvent(new Event("focus"))
	})
	await main
		.getByRole("region", { name: "Notification diagnostics", exact: true })
		.getByText("unsupported", { exact: true })
		.waitFor()
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
		await page.getByRole("button", { name: "Diagnostics options", exact: true }).click()
		await page.keyboard.press("Escape")
		assert.equal(
			await page
				.getByRole("button", { name: "Diagnostics options", exact: true })
				.evaluate((button) => button === document.activeElement),
			true,
		)
	}
	await page.evaluate(() => window.scrollTo(0, 0))
	await page.screenshot({ path: "/tmp/clara-native-diagnostics-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-diagnostics-phone.png" })
	await main.getByRole("region", { name: "Live Activity", exact: true }).scrollIntoViewIfNeeded()
	await page.screenshot({ path: "/tmp/clara-native-diagnostics-activity-phone.png" })
	await main.getByRole("region", { name: "Activity events", exact: true }).focus()
	await page.keyboard.press("ArrowRight")
	await page.waitForFunction(() => document.querySelector(".activity-scroll").scrollLeft > 0)
	profile = "user-2"
	data = { ...data, settings: { defaultModel: "Mary model" } }
	activity(sockets[1], 3, "old-profile.event", { text: "Must never appear" })
	await main.getByText("Mary model", { exact: true }).first().waitFor()
	assert.equal(await main.locator(".activity-row").count(), 0)
	assert.equal(await main.getByText("Must never appear", { exact: true }).count(), 0)
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main.getByText("Sign in to see diagnostics.", { exact: true }).waitFor()
	assert.equal(await main.getByText("Mary model", { exact: true }).count(), 0)
	assert.equal(await main.locator(".activity-row").count(), 0)
	profile = "user-1"
	failAuth = true
	await page.reload()
	await main.getByRole("alert").filter({ hasText: "Authentication unavailable" }).first().waitFor()
	assert.equal(await main.getByText("Sign in to see diagnostics.", { exact: true }).isVisible(), false)
	failAuth = false
	data = { ...data, settings: { defaultModel: "John model" } }
	await main.getByRole("button", { name: "Retry diagnostics", exact: true }).click()
	await main.getByText("John model", { exact: true }).first().waitFor()
	assert.equal(requests.filter((request) => request.method !== "GET").length, 0)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: native Diagnostics service/runtime/recall/permission parity, live replay/reset/recovery, stale/profile isolation and responsive layouts.",
	)
} finally {
	await fixture.close()
}
