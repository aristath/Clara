/* global document */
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
	const messages = [
		{ id: 1, role: "user", content: content("A saved question") },
		{ id: 2, role: "assistant", content: content("A saved answer") },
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
		if (path === "/api/sessions")
			return json(url.searchParams.has("listening") || url.searchParams.has("archived") ? [] : [session])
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
	assert.deepEqual(sends, [])
	assert.deepEqual(errors, [])
	console.log(
		"PASS: chat-open compaction, bounded transient retry, no duplicate preparation on refresh, lock/history guards and no message generation.",
	)
} finally {
	await browser.close()
}
