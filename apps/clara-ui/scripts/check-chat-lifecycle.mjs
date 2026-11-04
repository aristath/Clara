/* global document, window */
import { chromium } from "playwright-core"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"

const { listen } = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"))
const browser = await chromium.launch({ headless: true })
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
	const viewport = page.locator(".chat-history")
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
	await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		Alpine.$data(document.querySelector(".chat-workspace")).streaming.abort()
		window.lifecycleStream.close()
	})
	session.locked = true
	await refresh()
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
	assert.ok(
		await viewport.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop < 2),
		"a fresh chat follows its first reply even when the previous chat was scrolled up",
	)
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
	await browser.close()
}
