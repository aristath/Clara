/* global document, getComputedStyle, window */
import { nativeFixture } from "./native-fixture.mjs"
import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
const fixture = await nativeFixture(),
	listen = "127.0.0.1:" + fixture.port
const text = (text) => ({ type: "text", text })
const image = {
	type: "image",
	assetId: "fixture-image",
	filename: "Garden",
	mimeType: "image/svg+xml",
	source: "upload",
}
const initial = [
	{ id: 1, role: "user", content: { version: 1, parts: [text("Please explain this garden."), image] } },
	{
		id: 2,
		role: "assistant",
		content: { version: 1, parts: [text("<think>Look at the planting and the light.</think>")] },
	},
	{
		id: 3,
		role: "assistant",
		content: {
			version: 1,
			parts: [
				text(
					"## A quiet garden\n\n**Warm light**, green leaves, and `native plants`.\n\n- Keep the soil covered\n- Water deeply\n\n> Give the roots time.\n\n```js\n" +
						"const garden = 'green'; ".repeat(12) +
						"\n```\n\n| H | H | H | H | H | H | H | H | H | H | H | H | H | H | H | H | H | H | H | H |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n| x | x | x | x | x | x | x | x | x | x | x | x | x | x | x | x | x | x | x | x |\n\nI checked ",
				),
				{ type: "tool_call", id: "check", name: "garden_check", args: { light: "morning" } },
				text(" for you."),
			],
		},
	},
]
let messages, reactions, revision, writes, sends, starts, failWrite, failSend, failReaction, failReactionRead
let delayHistory = false,
	releaseHistory,
	captureHistory
function reset() {
	messages = structuredClone(initial)
	reactions = { 3: "heart" }
	revision = 1
	writes = []
	sends = []
	starts = []
	failWrite = failSend = failReaction = failReactionRead = false
}
reset()
const browser = fixture.browser
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
	const errors = []
	page.on("pageerror", (error) => errors.push(error.message))
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method()
		const json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: "fixture", users: [] })
		if (path === "/api/sessions") return json([{ id: "view-fixture", name: "Garden", locked: false }])
		if (path === "/api/sessions/view-fixture") return json({ id: "view-fixture", name: "Garden", locked: false })
		if (path === "/api/sessions/view-fixture/messages") {
			if (method === "PUT") {
				const body = request.postDataJSON()
				writes.push(structuredClone(body))
				if (failWrite) return json({ message: "History write interrupted" }, 503)
				messages = body.messages
				reactions = {}
				revision++
				return json({ messages, reactions })
			}
			const snapshot = structuredClone(messages)
			if (delayHistory) {
				delayHistory = false
				await new Promise((resolve) => {
					releaseHistory = resolve
					captureHistory()
				})
			}
			return json(snapshot)
		}
		if (path === "/api/sessions/view-fixture/reactions")
			return failReactionRead ? json({ message: "Offline" }, 503) : json(reactions)
		if (path === "/api/sessions/view-fixture/read") return json({ session: {}, read: [] })
		if (/^\/api\/messages\/\d+\/reaction$/.test(path)) {
			if (failReaction) return json({ message: "Reaction interrupted" }, 503)
			const id = Number(path.split("/")[3])
			if (method === "DELETE") delete reactions[id]
			else reactions[id] = request.postDataJSON().type
			return json({ ok: true })
		}
		if (path === "/api/chat/queue") {
			if (method === "POST") {
				const body = request.postDataJSON()
				sends.push(body)
				if (failSend) return json({ message: "Send interrupted" }, 503)
				messages.push({ id: 10, role: "user", content: body.content })
				revision++
				return json({ message: { sessionId: "view-fixture" } }, 202)
			}
			return json({ messages: [], run: null, historyRevision: String(revision) })
		}
		if (path === "/api/chat/steer") return json({ message: "No active run" }, 404)
		if (path === "/api/chat") {
			starts.push(request.postDataJSON())
			messages.push({ id: 11, role: "assistant", content: { version: 1, parts: [text("Regenerated answer")] } })
			revision++
			return route.fulfill({
				headers: { "content-type": "application/x-ndjson", "x-assistant-message-id": "11" },
				body: '{"type":"text","text":"Regenerated answer"}\n{"type":"stream_end"}\n',
			})
		}
		if (path === "/api/assets/fixture-image")
			return route.fulfill({
				contentType: "image/svg+xml",
				body: '<svg xmlns="http://www.w3.org/2000/svg" width="280" height="210"><rect width="280" height="210" fill="#243d29"/><circle cx="220" cy="45" r="24" fill="#cab36a"/><path d="M0 160 80 70l90 100 60-60 50 100H0" fill="#416543"/></svg>',
			})
		return json([])
	})
	const open = async () => {
		await page.goto("http://" + listen + "/chat?session=view-fixture")
		await page.locator(".chat-message.assistant h2").waitFor()
	}
	const user = page.locator(".chat-message.user").first(),
		answer = page.locator(".chat-message.assistant").last()
	await open()
	assert.equal(await page.locator(".chat-history .role").count(), 0)
	const geometry = await user.evaluate((node) => {
		const bounds = node.getBoundingClientRect(),
			parent = node.parentElement.getBoundingClientRect(),
			style = getComputedStyle(node)
		return {
			right: Math.abs(bounds.right - parent.right) < 2,
			bubble: style.backgroundColor,
			radius: style.borderRadius,
			font: getComputedStyle(node.querySelector(".markdown-content")).fontSize,
		}
	})
	assert.deepEqual(geometry, { right: true, bubble: "rgb(41, 41, 41)", radius: "16px", font: "16px" })
	await mkdir("/tmp/clara-ui-chat-parity", { recursive: true })
	await answer
		.getByRole("button", { name: "heart", exact: true })
		.filter({ has: page.locator("svg") })
		.waitFor()
	await page.waitForFunction(
		() =>
			document
				.querySelector('.chat-message.assistant:last-of-type [aria-label="heart"]')
				.getAttribute("aria-pressed") === "true",
	)
	await page.waitForTimeout(150)
	await page.screenshot({ path: "/tmp/clara-ui-chat-parity/native-desktop.png" })
	const up = answer.getByRole("button", { name: "thumbs up", exact: true })
	await up.click()
	await page.waitForFunction(
		() =>
			document
				.querySelector('.chat-message.assistant:last-of-type [aria-label="thumbs up"]')
				.getAttribute("aria-pressed") === "true",
	)
	failReactionRead = true
	await page.waitForTimeout(1100)
	assert.equal(await up.getAttribute("aria-pressed"), "true")
	failReaction = true
	await answer.getByRole("button", { name: "heart", exact: true }).click()
	await page.getByRole("alert").filter({ hasText: "Reaction interrupted" }).waitFor()
	assert.equal(await up.getAttribute("aria-pressed"), "true")
	failReaction = failReactionRead = false
	await up.click()
	await page.waitForFunction(
		() =>
			document
				.querySelector('.chat-message.assistant:last-of-type [aria-label="thumbs up"]')
				.getAttribute("aria-pressed") === "false",
	)
	await answer.locator(".tool-details").click()
	await page.getByRole("dialog").waitFor()
	assert.equal(await page.getByRole("group", { name: "Message actions" }).count(), 0)
	assert.equal(await page.getByRole("dialog").getAttribute("aria-modal"), "false")
	await page.keyboard.press("Escape")
	const reasoning = page.locator(".activity-group")
	await reasoning.locator("summary").click()
	await reasoning.locator("li").first().focus()
	await page.keyboard.press("Enter")
	await reasoning.getByRole("group", { name: "Message actions" }).waitFor()
	await reasoning.getByRole("button", { name: "Cancel", exact: true }).click()
	await user.locator(".chat-message-content").click({ position: { x: 30, y: 10 } })
	await user.getByRole("button", { name: "Edit and resend", exact: true }).click()
	const edit = page.getByRole("textbox", { name: "Edit message", exact: true })
	await edit.fill("/garden Edited prompt")
	assert.equal(await user.getByRole("button", { name: "Preview Garden", exact: true }).count(), 1)
	failWrite = true
	await edit.press("Enter")
	await page.getByRole("alert").filter({ hasText: "History write interrupted" }).waitFor()
	assert.equal(await edit.inputValue(), "/garden Edited prompt")
	assert.equal(messages.length, 3)
	failWrite = false
	failSend = true
	await edit.press("Enter")
	await page.getByRole("alert").filter({ hasText: "Send interrupted" }).waitFor()
	assert.equal(writes.at(-1).expectedLastMessageId, 3)
	assert.deepEqual(writes.at(-1).messages, [])
	assert.equal(sends.at(-1).content.parts.length, 2)
	assert.deepEqual(sends.at(-1).content.parts[0], text("/garden Edited prompt"))
	assert.equal(sends.at(-1).content.parts[1].assetId, image.assetId)
	assert.equal(sends.at(-1).content.parts[1].filename, image.filename)
	assert.equal(sends.at(-1).skillId, undefined)
	const requestId = sends.at(-1).requestId
	await page.reload()
	await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
	failSend = false
	await page.getByRole("button", { name: "Retry", exact: true }).click()
	await page.waitForFunction(() =>
		document.querySelector(".chat-message.user:not(.chat-pending-send)")?.textContent.includes("Edited prompt"),
	)
	assert.equal(sends.at(-1).requestId, requestId)
	reset()
	await open()
	await answer.locator("h2").click()
	assert.equal(await answer.getByRole("button", { name: "Edit and resend", exact: true }).count(), 0)
	assert.equal(await answer.getByRole("button", { name: "Resend", exact: true }).count(), 0)
	assert.equal(await answer.getByRole("button", { name: "Revert", exact: true }).count(), 0)
	await page.evaluate(() => {
		const row = document.querySelector(".chat-message.assistant:last-of-type clara-message")
		for (const action of ["edit", "save", "resend", "revert"])
			row.dispatchEvent(new CustomEvent("chat-message-action", { bubbles: true, detail: { action, id: 3 } }))
	})
	assert.equal(await page.getByRole("textbox", { name: "Edit message", exact: true }).count(), 0)
	assert.equal(writes.length, 0)
	assert.equal(starts.length, 0)
	await answer.getByRole("button", { name: "Redo", exact: true }).click()
	await page.getByText("Regenerated answer", { exact: true }).waitFor()
	assert.deepEqual(
		writes.at(-1).messages.map((message) => message.id),
		[1, 2],
	)
	assert.deepEqual(starts.at(-1).messages, [])
	assert.equal(starts.at(-1).newThoughtMessageId, 2)
	assert.equal(sends.length, 0)
	reset()
	await open()
	const earlierThought = page.locator(".activity-group")
	await earlierThought.locator("summary").click()
	await earlierThought.locator("li").first().focus()
	await page.keyboard.press("Enter")
	await earlierThought.getByRole("button", { name: "Redo", exact: true }).click()
	await page.getByText("Regenerated answer", { exact: true }).waitFor()
	assert.deepEqual(
		writes.at(-1).messages.map((message) => message.id),
		[1],
	)
	assert.equal(starts.at(-1).newThoughtMessageId, undefined)
	assert.equal(sends.length, 0)

	reset()
	await open()
	// A history read started before a user Revert must not resurrect discarded messages.
	const captured = new Promise((resolve) => {
		captureHistory = resolve
	})
	delayHistory = true
	revision++
	await captured
	await user.locator(".chat-message-content").click({ position: { x: 30, y: 10 } })
	await user.getByRole("button", { name: "Revert", exact: true }).click()
	await page.waitForFunction(() => document.querySelectorAll(".chat-message").length === 0)
	releaseHistory()
	await page.waitForTimeout(100)
	assert.equal(await page.locator(".chat-message").count(), 0)
	assert.deepEqual(
		messages.map((message) => message.id),
		[],
	)
	assert.equal(starts.length, 0)
	reset()
	await open()
	await page.setViewportSize({ width: 390, height: 844 })
	await page.mouse.move(389, 1)
	await page.screenshot({ path: "/tmp/clara-ui-chat-parity/native-mobile.png" })
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
	assert.ok(await answer.locator("pre").evaluate((node) => node.scrollWidth <= node.clientWidth))
	assert.ok(await answer.locator("table").evaluate((node) => node.scrollWidth > node.clientWidth))
	assert.deepEqual(errors, [])
	console.log(
		"PASS: chat bubbles, typography and mobile overflow; source-message actions; receipt popovers; reactions and partial failures; edit preserves attachments; failed writes retain editor; failed sends survive reload with stable retry IDs; assistant redo retains the exact prefix without duplicate prompts; user-only edits/resends; canonical revert.",
	)
} finally {
	await fixture.close()
}
