/* global window, document, InputEvent */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"

const fixture = await nativeFixture()
try {
	const context = await fixture.browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true }),
		errors = [],
		writes = []
	let profile = "user-1"
	await context.routeWebSocket("**/api/live/ws", (socket) =>
		socket.send(JSON.stringify({ type: "hello", instance: "drafts" })),
	)
	await context.route("**/api/**", (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			json = (body) => route.fulfill({ json: body })
		if (request.method() !== "GET") writes.push(path)
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: profile, users: [] })
		if (path === "/api/settings") return json({ defaultModel: "fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { models: ["fixture"] } })
		if (path === "/api/sessions") return json([])
		if (/^\/api\/sessions\/[^/]+$/.test(path))
			return json({ id: path.split("/").at(-1), name: "Draft test", locked: false })
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		return json([])
	})
	await context.addInitScript(() => {
		const seed = JSON.parse(sessionStorage.getItem("fixture.draftRecord") || "null")
		if (seed) {
			localStorage.removeItem(seed.key)
			;(seed.legacy ? sessionStorage : localStorage).setItem(seed.key, seed.raw)
			sessionStorage.removeItem("fixture.draftRecord")
		}
		window.blockDraftReads = sessionStorage.getItem("fixture.blockDraftReads") === "true"
		window.blockDraftRecovery = sessionStorage.getItem("fixture.blockDraftRecovery") === "true"
		const read = Storage.prototype.getItem,
			write = Storage.prototype.setItem
		Storage.prototype.getItem = function (key) {
			if (this === localStorage && key.startsWith("clara-ui-draft:") && window.blockDraftReads)
				throw Error("Read interrupted")
			return read.call(this, key)
		}
		Storage.prototype.setItem = function (key, value) {
			if (this === localStorage && key.includes(":recovery:") && window.blockDraftRecovery)
				throw Error("Recovery unavailable")
			return write.call(this, key, value)
		}
	})
	const base = `http://127.0.0.1:${fixture.port}`,
		key = "clara-ui-draft:user-1:one"
	const open = async (chat = "one") => {
		const page = await context.newPage()
		page.setDefaultTimeout(10000)
		page.on("pageerror", (error) => errors.push(error.message))
		await page.goto(base + "/chat?session=" + chat)
		await page.waitForFunction(() => !document.querySelector('textarea[aria-label="Message"]')?.disabled)
		return page
	}
	let page = await open(),
		input = page.getByRole("textbox", { name: "Message", exact: true })
	const draft = "A reply that survives\nportrait → landscape ❤️"
	await input.fill(draft)
	await page.setViewportSize({ width: 844, height: 390 })
	await page.evaluate(() => window.dispatchEvent(new Event("orientationchange")))
	assert.equal(await input.inputValue(), draft)
	await page.reload()
	await page.waitForFunction(() =>
		document.querySelector('textarea[aria-label="Message"]').value.includes("portrait"),
	)
	assert.equal(await input.inputValue(), draft)
	// Input is durable before Alpine's deferred model watchers or a lifecycle callback run.
	assert.equal(
		await page.evaluate((key) => {
			const input = document.querySelector('textarea[aria-label="Message"]')
			input.value += "\nLast keystroke"
			input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }))
			return JSON.parse(localStorage.getItem(key)).draft
		}, key),
		draft + "\nLast keystroke",
	)
	await page.evaluate(() => window.dispatchEvent(new Event("pagehide")))
	await page.close()
	page = await open()
	input = page.getByRole("textbox", { name: "Message", exact: true })
	assert.equal(await input.inputValue(), draft + "\nLast keystroke")
	assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), key), null)
	// Other chats and authenticated profiles have independent unfinished replies.
	await page.close()
	page = await open("two")
	assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), "")
	await page.getByLabel("Message", { exact: true }).fill("Second chat")
	await page.close()
	profile = "user-2"
	page = await open()
	assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), "")
	await page.getByLabel("Message", { exact: true }).fill("Mary's reply")
	await page.close()
	profile = "user-1"
	page = await open()
	assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), draft + "\nLast keystroke")
	// Upgrade existing tab-only work without replaying an unconfirmed send.
	await page.evaluate((key) => {
		sessionStorage.setItem(
			"fixture.draftRecord",
			JSON.stringify({
				key,
				legacy: true,
				raw: JSON.stringify({
					draft: "Existing draft",
					attachments: [],
					outbox: [
						{
							requestId: "retained-request",
							sessionId: "one",
							text: "Unconfirmed reply",
							content: { version: 1, parts: [{ type: "text", text: "Unconfirmed reply" }] },
						},
					],
				}),
			}),
		)
	}, key)
	await page.reload()
	await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
	assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), "Existing draft")
	assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), key), null)
	await page.close()
	page = await open()
	await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
	assert.equal(
		await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).outbox[0].requestId, key),
		"retained-request",
	)
	// A temporarily unreadable record cannot be overwritten by an empty composer.
	await page.evaluate(() => sessionStorage.setItem("fixture.blockDraftReads", "true"))
	await page.reload()
	await page
		.getByText("Saved draft could not be read. Its original is retained while you keep using chat.", {
			exact: true,
		})
		.waitFor()
	await page.getByLabel("Message", { exact: true }).fill("Typed during read outage")
	await page.evaluate(() => {
		window.blockDraftReads = false
	})
	assert.equal(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).draft, key), "Existing draft")
	// Damaged records stay intact until a recovery copy can be written.
	await page.evaluate((key) => {
		sessionStorage.removeItem("fixture.blockDraftReads")
		sessionStorage.setItem("fixture.blockDraftRecovery", "true")
		sessionStorage.setItem("fixture.draftRecord", JSON.stringify({ key, raw: "{retained damaged draft" }))
	}, key)
	await page.reload()
	await page
		.getByText("Saved draft could not be read. Its original is retained while you keep using chat.", {
			exact: true,
		})
		.waitFor()
	await page.evaluate(() => {
		window.blockDraftRecovery = true
	})
	await page.getByLabel("Message", { exact: true }).fill("Healthy replacement")
	assert.equal(await page.evaluate((key) => localStorage.getItem(key), key), "{retained damaged draft")
	await page.evaluate(() => {
		window.blockDraftRecovery = false
	})
	await page.getByLabel("Message", { exact: true }).fill("Healthy replacement recovered")
	assert(
		await page.evaluate(
			(key) =>
				Object.keys(localStorage).some(
					(name) =>
						name.startsWith(key + ":recovery:") && localStorage.getItem(name) === "{retained damaged draft",
				),
			key,
		),
	)
	assert.equal(
		await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).draft, key),
		"Healthy replacement recovered",
	)
	assert.deepEqual(
		writes.filter((path) => !path.endsWith("/compaction")),
		[],
	)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: chat drafts survive rotation, reload and a fresh WebView; immediate composing input saves, chat/profile isolation, tab-only draft/outbox migration, request identity, and unreadable-record recovery; no sends replayed.",
	)
} finally {
	await fixture.close()
}
