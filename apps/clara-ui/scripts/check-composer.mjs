/* global document, location, innerWidth, getComputedStyle */
import { nativeFixture } from "./native-fixture.mjs"
import assert from "node:assert/strict"
const fixture = await nativeFixture(),
	listen = "127.0.0.1:" + fixture.port
const base = "http://" + listen
const browser = fixture.browser
const errors = []
const text = (s) => ({ version: 1, parts: [{ type: "text", text: s }] })
let holdEnqueue = true,
	releaseEnqueue
let messages = [],
	pending = [],
	running = false,
	enqueues = [],
	stops = 0,
	thoughts = 0,
	uploads = 0,
	fails = false,
	steerCalls = 0,
	streamCount = 0,
	holdStream = false,
	releaseStream = null,
	breakNextStream = false,
	awaitingResume = false,
	resumedStreams = 0,
	resumedAssistant = 0
const session = { id: "fixture-chat", name: "Composer test", archived_at: null, locked: false, chat_brain: "normal" }
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
page.on("pageerror", (e) => errors.push(e.message))
await page.route("**/api/**", async (route) => {
	const request = route.request(),
		u = new URL(request.url()),
		path = u.pathname,
		method = request.method()
	const json = (body, status = 200) => route.fulfill({ status, json: body })
	if (path === "/api/auth/status")
		return json({ authenticated: true, activeUserId: "user-1", users: [{ id: "user-1", label: "John" }] })
	if (path === "/api/sessions" && method === "GET") return json(enqueues.length ? [session] : [])
	if (path === "/api/sessions" && method === "POST") return json(session, 201)
	if (path === "/api/sessions/" + session.id) return json(session)
	if (path === "/api/sessions/" + session.id + "/messages") {
		if (method === "DELETE") {
			messages = []
			return json({ ok: true })
		}
		return json(messages)
	}
	if (path === "/api/skills")
		return json([{ id: "garden", name: "Garden", description: "Garden skill", disabled: false }])
	if (path === "/api/settings")
		return json({ defaultModel: "9b-mtp", llmBaseUrl: "http://127.0.0.1:8080/v1", contextSize: 0, mcpServers: [] })
	if (path === "/api/settings/device") return json({ ok: true })
	if (path === "/api/health") return json({ llm: { models: ["9b-mtp", "other-model"] } })
	if (path === "/api/chat/queue" && method === "GET")
		return json({
			historyRevision: JSON.stringify(messages),
			messages: pending,
			run: running ? { id: "fixture-run", assistantMessageId: 2, phase: "responding" } : null,
		})
	if (path === "/api/chat/queue" && method === "POST") {
		const body = request.postDataJSON()
		enqueues.push(body)
		if (holdEnqueue)
			await new Promise((resolve) => {
				releaseEnqueue = resolve
			})
		if (fails) return json({ message: "Connection failed" }, 503)
		messages.push({ id: messages.length + 1, role: "user", content: body.content })
		return json(
			{
				message: {
					id: enqueues.length,
					sessionId: session.id,
					requestId: body.requestId,
					status: "queued",
					content: body.content,
				},
			},
			202,
		)
	}
	if (path === "/api/chat/steer") {
		steerCalls++
		if (running) {
			messages.push({ id: messages.length + 10, role: "user", content: request.postDataJSON().content })
			return json({ messageId: messages.at(-1).id, queued: true }, 202)
		}
		return json({ message: "No active chat run to steer" }, 404)
	}
	if (path === "/api/chat/attachments") {
		uploads++
		assert.ok(request.headers()["x-clara-filename"])
		return json(
			{
				type: "external_context",
				uri: "@/assets/file.txt",
				label: decodeURIComponent(request.headers()["x-clara-filename"]),
				mimeType: "text/plain",
				sizeBytes: 2048,
				text: "Attached file",
			},
			201,
		)
	}
	if (path === "/api/chat" && method === "DELETE") {
		stops++
		running = false
		releaseStream?.()
		return route.fulfill({ status: 204 })
	}
	if (path === "/api/chat" && method === "POST") {
		thoughts++
		running = true
	}
	if (path === "/api/chat" && breakNextStream) {
		breakNextStream = false
		awaitingResume = true
		resumedAssistant = Math.max(...messages.map((message) => message.id)) + 1
		return route.fulfill({
			headers: {
				"content-type": "application/x-ndjson",
				"x-clara-chat-liveness": "1",
				"x-chat-run-id": "fixture-run",
				"x-assistant-message-id": String(resumedAssistant),
				"x-chat-original-assistant-message-id": String(resumedAssistant),
			},
			body: JSON.stringify({ type: "text", text: "First ", eventIndex: 0 }) + "\n",
		})
	}
	if (path === "/api/chat" && awaitingResume) {
		assert.equal(u.searchParams.get("afterEventIndex"), "0")
		assert.equal(u.searchParams.get("runId"), "fixture-run")
		awaitingResume = false
		resumedStreams++
		running = false
		messages.push({ id: resumedAssistant, role: "assistant", content: text("First resumed") })
		return route.fulfill({
			headers: {
				"content-type": "application/x-ndjson",
				"x-clara-chat-liveness": "1",
				"x-chat-run-id": "fixture-run",
				"x-assistant-message-id": String(resumedAssistant),
				"x-chat-original-assistant-message-id": String(resumedAssistant),
			},
			body:
				JSON.stringify({ type: "text", text: "resumed", eventIndex: 1 }) +
				"\n" +
				JSON.stringify({ type: "stream_end" }) +
				"\n",
		})
	}
	if (path === "/api/chat") {
		streamCount++
		if (holdStream)
			await new Promise((resolve) => {
				releaseStream = resolve
			})
		const event = { type: "text", text: "Streaming reply", eventIndex: 0 }
		const assistantId = Math.max(2, ...messages.map((message) => message.id)) + 1
		messages.push({ id: assistantId, role: "assistant", content: text("Streaming reply") })
		running = false
		return route.fulfill({
			headers: {
				"content-type": "application/x-ndjson",
				"x-chat-run-id": "fixture-run-" + assistantId,
				"x-assistant-message-id": String(assistantId),
				"x-chat-original-assistant-message-id": String(assistantId),
				"x-clara-chat-liveness": "1",
			},
			body: JSON.stringify(event) + '\n{"type":"stream_end"}\n',
		})
	}
	return json({ message: "Unexpected fixture route " + path }, 404)
})
try {
	await page.goto(base + "/chat")
	const input = page.getByRole("textbox", { name: "Message", exact: true })
	await input.waitFor()
	await input.fill("First line")
	await input.press("Shift+Enter")
	await input.press("a")
	assert.equal(await input.inputValue(), "First line\na")
	await input.press("Enter")
	const sending = page.locator(".chat-history .chat-pending-send")
	await sending.getByText("Sending…", { exact: true }).waitFor()
	assert.equal(await sending.locator(".chat-send-text").textContent(), "First line\na")
	const sendingStyle = await sending.evaluate((node) => ({
		radius: getComputedStyle(node).borderRadius,
		height: node.getBoundingClientRect().height,
		whitespace: getComputedStyle(node).whiteSpace,
	}))
	assert.equal(sendingStyle.radius, "16px")
	assert.equal(sendingStyle.whitespace, "normal")
	assert.ok(sendingStyle.height < 140)
	assert.equal(await input.evaluate((node) => getComputedStyle(node).outlineStyle), "none")
	await page.setViewportSize({ width: 390, height: 844 })
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
	await page.screenshot({ path: "/tmp/clara-ui-sending-mobile.png" })
	await page.setViewportSize({ width: 1280, height: 900 })
	holdEnqueue = false
	releaseEnqueue()
	await page.waitForFunction(() => new URL(location.href).searchParams.has("session"))
	await page.locator("clara-message").filter({ hasText: "First line" }).waitFor()
	assert.equal(
		(await page.locator("clara-message").filter({ hasText: "First line" }).innerText()).trim(),
		"First line\na",
	)
	assert.equal(enqueues.length, 1)
	assert.equal(await input.inputValue(), "")
	// A persisted user message must not also appear as a second queue bubble.
	pending = [
		{ id: 1, requestId: enqueues[0].requestId, messageId: 1, content: text("First line\na"), status: "running" },
	]
	await page.waitForResponse(
		(response) => new URL(response.url()).pathname === "/api/chat/queue" && response.request().method() === "GET",
	)
	await page.waitForTimeout(50)
	assert.equal(await page.locator(".chat-history .chat-pending-send").count(), 0)
	pending = []
	// Hold deferred UI callbacks while typing, then release them before the next
	// character. Emoji completion must never move a user's newer caret.
	await page.clock.install()
	await input.fill("Quick :facep")
	await page.getByRole("option", { name: /:facepalm:$/ }).waitFor()
	await page.clock.pauseAt(new Date(Date.now() + 50))
	try {
		await input.press("Enter")
		await input.pressSequentially(" indeed")
		await page.clock.runFor(100)
		await input.press("!")
		assert.equal(await input.inputValue(), "Quick 🤦 indeed!")
	} finally {
		await page.clock.resume()
	}
	assert.equal(enqueues.length, 1)
	await input.fill("/he")
	await page.getByRole("button", { name: "/help Show slash commands." }).click()
	assert.equal(await input.inputValue(), "/help")
	await input.press("Enter")
	await page.getByRole("button", { name: "/clear Clear the current chat." }).waitFor()
	await page.getByRole("button", { name: "Close commands" }).click()
	await input.fill("/model")
	await input.press("Enter")
	await page.getByRole("button", { name: "other-model" }).click()
	await page.getByText("Model: other-model", { exact: true }).waitFor()
	await page.getByRole("button", { name: "Add attachment" }).click()
	await page.getByText("Camera", { exact: true }).waitFor()
	await page
		.locator("#chat-files")
		.setInputFiles({ name: "example.txt", mimeType: "text/plain", buffer: Buffer.alloc(2048, 120) })
	await page.getByText("example.txt", { exact: true }).waitFor()
	await page.getByText("Uploading…", { exact: false }).waitFor({ state: "hidden" })
	await page.getByText("text/plain · 2.0 KiB", { exact: true }).waitFor()
	assert.equal(uploads, 1)
	await page.getByRole("button", { name: "Remove example.txt" }).click()
	await page.getByText("example.txt", { exact: true }).waitFor({ state: "hidden" })
	await input.fill("Must survive")
	fails = true
	await input.press("Enter")
	await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
	const requestId = enqueues.at(-1).requestId
	await page.reload()
	await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
	fails = false
	await page.getByRole("button", { name: "Retry", exact: true }).click()
	await page.locator(".chat-history clara-message").getByText("Must survive", { exact: true }).waitFor()
	assert.equal(enqueues.at(-1).requestId, requestId)
	// Send a steer while a turn is active, then stop the same run.
	const enqueueCount = enqueues.length
	running = true
	holdStream = true
	await page.getByRole("button", { name: "Stop", exact: true }).waitFor()
	await input.fill("Steer this turn")
	await input.press("Enter")
	await page.locator(".chat-history clara-message").getByText("Steer this turn", { exact: true }).waitFor()
	assert.equal(enqueues.length, enqueueCount)
	await page.getByRole("button", { name: "Stop", exact: true }).click()
	assert.equal(stops, 1)
	holdStream = false
	// Receive the stream and allow a new thought afterwards.

	await page.getByText("Streaming reply", { exact: true }).waitFor()
	const think = page.getByRole("button", { name: "New thought", exact: true })
	await page.waitForFunction(() => !document.querySelector('[aria-label="New thought"]').disabled)
	await think.click()
	await page.waitForFunction(() => !document.querySelector('[aria-label="New thought"]').disabled)
	assert.equal(thoughts, 1)
	assert.ok(steerCalls > 0 && streamCount > 0)
	breakNextStream = true
	running = true
	await page.locator(".chat-history").getByText("First resumed", { exact: true }).waitFor()
	assert.equal(resumedStreams, 1)
	assert.equal(await page.locator(".chat-history").getByText("First resumed", { exact: true }).count(), 1)

	await page.setViewportSize({ width: 390, height: 844 })
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
	const bounds = await page.locator(".chat-composer").boundingBox()
	assert.ok(bounds.y + bounds.height <= 844)

	assert.equal(await page.locator("header:visible").count(), 0)
	assert.equal(await page.locator("footer.clara-systembar").count(), 1)
	assert.equal(await page.getByRole("button", { name: "Pause listening", exact: true }).isVisible(), false)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: multiline/Enter; emoji; slash commands/model; attachment picker/upload/removal; retry retains request ID across reload; streaming, active-run steering, Stop/New thought, cursor-based reconnect; mobile bottom layout; idle listening controls remain hidden; no JavaScript errors.",
	)
} finally {
	await fixture.close()
}
