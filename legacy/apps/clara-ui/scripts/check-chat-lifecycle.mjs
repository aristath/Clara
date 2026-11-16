/* global document, window */
import { nativeFixture } from "./native-fixture.mjs"
import assert from "node:assert/strict"

const fixture = await nativeFixture(),
	listen = "127.0.0.1:" + fixture.port
const browser = fixture.browser
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		compactions = [],
		sends = []
	let failCompaction = true
	const session = { id: "lifecycle", name: "Lifecycle", locked: false, listening_mode: "disabled" }
	const content = (text) => ({ version: 1, parts: [{ type: "text", text }] })
	const answer = "A saved answer\n\n" + "Earlier content to read while Clara continues.\n\n".repeat(65)
	const messages = [
		{ id: 1, role: "user", content: content("A saved question") },
		{ id: 2, role: "assistant", content: content(answer) },
	]
	page.on("pageerror", (error) => errors.push(error.message))
	await page.clock.install()
	await page.routeWebSocket("**/api/live/ws", (socket) =>
		socket.send(JSON.stringify({ type: "hello", instance: "lifecycle" })),
	)
	await page.route("**/api/**", (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: "fixture", users: [] })
		if (path === "/api/sessions" && request.method() === "POST")
			return json({ ...session, id: "fresh-lifecycle", locked: false }, 201)
		if (path === "/api/sessions")
			return json(url.searchParams.has("listening") || url.searchParams.has("archived") ? [] : [session])
		if (path === "/api/sessions/fresh-lifecycle") return json({ ...session, id: "fresh-lifecycle", locked: false })
		if (path === "/api/sessions/fresh-lifecycle/messages") return json([])
		if (path === "/api/settings") return json({ defaultModel: "fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { models: ["fixture"] } })
		if (path === "/api/sessions/lifecycle") return json(session)
		if (path === "/api/sessions/lifecycle/messages") return json(messages)
		if (path === "/api/sessions/lifecycle/reactions") return json({})
		if (path === "/api/sessions/lifecycle/context") return json({ ok: true })
		if (path === "/api/sessions/lifecycle/compaction") {
			compactions.push(request.method())
			return failCompaction ? json({ message: "Preparation unavailable" }, 503) : json({ queued: true }, 202)
		}
		if ((path === "/api/chat" || path === "/api/chat/queue") && request.method() === "POST") sends.push(path)
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		return json([])
	})
	const refresh = () =>
		page.evaluate(async () => {
			const { default: Alpine } = await import("/vendor/alpine.min.js")
			await Alpine.$data(document.querySelector(".chat-workspace")).refresh()
		})
	await page.goto("http://" + listen + "/chat?session=lifecycle")
	await page.getByText("A saved answer", { exact: true }).waitFor()
	assert.deepEqual(compactions, ["POST"])
	assert.equal(await page.getByRole("textbox", { name: "Message", exact: true }).isEnabled(), true)
	assert.equal(await page.locator(".chat-error:visible").count(), 0)
	failCompaction = false
	const retry = page.waitForResponse(
		(response) => response.url().endsWith("/compaction") && response.status() === 202,
	)
	await page.clock.fastForward(6000)
	await refresh()
	await retry
	assert.equal(compactions.length, 2)
	await page.clock.fastForward(10000)
	await refresh()
	assert.equal(compactions.length, 2, "ordinary refreshes must not requeue accepted preparation")
	// Routine activity must not resize the dock or move the conversation, even
	// when several long labels arrive together on a phone or while following.
	for (const width of [390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		for (const gap of [200, 0]) {
			const activity = async (status = {}) => {
				await page.evaluate(async (status) => {
					const { default: Alpine } = await import("/vendor/alpine.min.js")
					const state = Alpine.$data(document.querySelector(".chat-workspace"))
					Object.assign(state, {
						recallBusy: false,
						notice: "",
						liveStatus: "live",
						activity: null,
						...status,
					})
					state.queue = { ...state.queue, run: status.activity ? { id: "status-only" } : null }
				}, status)
				await page.clock.runFor(50)
			}
			await activity()
			await page.locator("html").evaluate((node, gap) => {
				node.scrollTop = node.scrollHeight - node.clientHeight - gap
			}, gap)
			await page.clock.runFor(50)
			const geometry = () =>
				page.evaluate(() => {
					const dock = document.querySelector(".chat-dock").getBoundingClientRect(),
						message = document.querySelector(".chat-message").getBoundingClientRect(),
						viewport = document.scrollingElement
					return {
						dockY: dock.y,
						dockHeight: dock.height,
						messageY: message.y,
						scrollTop: viewport.scrollTop,
						height: viewport.scrollHeight,
					}
				})
			const before = await geometry()
			for (const status of [
				{ recallBusy: true },
				{ activity: { label: "Processing…" } },
				{ liveStatus: "connecting" },
				{ liveStatus: "disconnected" },
				{ notice: "Temporary notice. ".repeat(20) },
				{
					recallBusy: true,
					activity: { label: "Long activity label. ".repeat(20) },
					liveStatus: "disconnected",
					notice: "Temporary notice. ".repeat(20),
				},
				{},
			]) {
				await activity(status)
				assert.deepEqual(await geometry(), before, `activity must not shift chat at ${width}px, gap ${gap}`)
			}
		}
	}
	await page.setViewportSize({ width: 390, height: 844 })
	await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		const body = new ReadableStream({
			start(controller) {
				window.lifecycleStream = controller
			},
		})
		void Alpine.$data(document.querySelector(".chat-workspace")).follow({
			runId: "lifecycle-run",
			assistantMessageId: 2,
			originalAssistantMessageId: 2,
			requiresEndEvent: true,
			body,
		})
	})
	const viewport = page.locator("html")
	assert.ok(
		await viewport.evaluate((node) => node.scrollHeight > node.clientHeight),
		"the document grows with long chats",
	)
	assert.ok(
		await page.locator(".chat-history").evaluate((node) => node.scrollHeight <= node.clientHeight + 1),
		"history has no independent scroll area",
	)
	const composer = await page.locator(".chat-composer").boundingBox()
	const bar = await page.locator(".clara-systembar").boundingBox()
	assert.ok(composer.y + composer.height <= bar.y + 1, "composer stays above the system bar")
	const position = async (gap) => {
		await viewport.evaluate((node, gap) => {
			node.scrollTop = node.scrollHeight - node.clientHeight - gap
		}, gap)
		await page.clock.runFor(50)
		await page.waitForTimeout(50)
		return viewport.evaluate((node) => node.scrollTop)
	}
	const stream = async (delta) => {
		await page.evaluate(
			(text) =>
				window.lifecycleStream.enqueue(new TextEncoder().encode(JSON.stringify({ type: "text", text }) + "\n")),
			delta,
		)
		await page.clock.runFor(50)
		await page.waitForTimeout(50)
	}
	const reading = await position(100)
	await stream(answer + "First streaming paragraph.\n\n")
	assert.equal(
		await viewport.evaluate((node) => node.scrollTop),
		reading,
		"streaming must preserve a reader 100px above the bottom",
	)
	await position(30)
	await stream("Second streaming paragraph.\n\n")
	assert.ok(await viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop < 2))
	const earlier = await position(200)
	await stream("Third streaming paragraph.\n\n")
	assert.equal(await viewport.evaluate((node) => node.scrollTop), earlier)
	await position(0)
	await stream("Fourth streaming paragraph.\n\n")
	assert.ok(await viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop < 2))
	// The terminal reduces the page viewport, without giving history a scroller.
	await page.evaluate(() => {
		document.documentElement.dataset.terminalOpen = "true"
		document.documentElement.style.setProperty("--clara-terminal-height", "250px")
	})
	const split = page.locator("#clara-page")
	await split.evaluate((node) => {
		node.scrollTop = node.scrollHeight
		node.dispatchEvent(new Event("scroll"))
	})
	await stream("Reply while the terminal is open.\n\n")
	await page.waitForFunction(() => {
		const node = document.getElementById("clara-page")
		return node.scrollHeight - node.scrollTop - node.clientHeight < 2
	})
	const splitComposer = await page.locator(".chat-composer").boundingBox(),
		splitBounds = await split.boundingBox()
	assert.ok(splitComposer.y + splitComposer.height <= splitBounds.y + splitBounds.height + 1)
	assert.ok(await page.locator(".chat-history").evaluate((node) => node.scrollHeight <= node.clientHeight + 1))
	await page.evaluate(() => {
		document.documentElement.dataset.terminalOpen = "false"
		document.documentElement.style.removeProperty("--clara-terminal-height")
	})
	await position(0)
	await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		Alpine.$data(document.querySelector(".chat-workspace")).streaming.abort()
		window.lifecycleStream.close()
	})
	session.locked = true
	await refresh()
	await page.getByText("This chat is locked.", { exact: true }).waitFor()
	assert.equal(compactions.length, 2)
	session.locked = false
	const reopened = page.waitForResponse((response) => response.url().endsWith("/compaction"))
	await refresh()
	await reopened
	assert.equal(compactions.length, 3, "unlocking a chat starts a new preparation lifecycle")
	await page.reload()
	await page.getByText("A saved answer", { exact: true }).waitFor()
	assert.equal(compactions.length, 4)
	session.history_error = "History temporarily unavailable"
	await refresh()
	await page.reload()
	await page.getByText("History temporarily unavailable", { exact: true }).waitFor()
	assert.equal(compactions.length, 4)
	delete session.history_error
	session.locked = true
	await page.reload()
	await page.getByText("This chat is locked.", { exact: true }).waitFor()
	assert.equal(compactions.length, 4)
	session.locked = false
	await refresh()
	await page.clock.runFor(50)
	await page.waitForTimeout(50)
	await position(200)
	const input = page.getByRole("textbox", { name: "Message", exact: true })
	await input.fill("/new")
	await input.press("Enter")
	await page.getByText("New chat created.", { exact: true }).waitFor()
	await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		const body = new ReadableStream({
			start(controller) {
				window.lifecycleStream = controller
			},
		})
		void Alpine.$data(document.querySelector(".chat-workspace")).follow({
			runId: "fresh-run",
			assistantMessageId: 3,
			originalAssistantMessageId: 3,
			requiresEndEvent: true,
			body,
		})
	})
	await stream("A fresh chat response.\n\n".repeat(65))
	await page.waitForFunction(() => {
		const node = document.scrollingElement
		return node.scrollHeight - node.clientHeight - node.scrollTop < 2
	})
	assert.equal(await page.getByText("A saved answer", { exact: true }).count(), 0)

	await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		Alpine.$data(document.querySelector(".chat-workspace")).streaming.abort()
		window.lifecycleStream.close()
	})
	assert.deepEqual(sends, [])
	assert.deepEqual(errors, [])
	console.log(
		"PASS: chat-open compaction with transient recovery and access guards; streaming preserves reading position and resumes following near the bottom; no message generation.",
	)
} finally {
	await fixture.close()
}
