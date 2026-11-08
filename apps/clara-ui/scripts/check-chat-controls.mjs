/* global document, window */
import { nativeFixture } from "./native-fixture.mjs"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
const fixture = await nativeFixture(),
	listen = "127.0.0.1:" + fixture.port
const base = "http://" + listen
const text = (value) => ({ version: 1, parts: [{ type: "text", text: value }] })
let session = {
	id: "controls-chat",
	name: "Controls chat",
	agent_id: "persona",
	archived_at: null,
	locked: false,
	private: false,
	advanced_tools_enabled: false,
}
let messages = [
	{ id: 1, role: "user", content: text("Original question") },
	{
		id: 2,
		role: "assistant",
		content: {
			version: 1,
			parts: [
				{ type: "text", text: "Private transcript sentinel" },
				{
					type: "image",
					assetId: "media-fixture",
					filename: "Garden",
					mimeType: "image/svg+xml",
					source: "tool",
				},
				{ type: "audio", assetId: "audio-fixture", filename: "song.wav", mimeType: "audio/wav" },
			],
		},
	},
]
let asset = {
	id: "media-fixture",
	filename: "Garden.svg",
	url: "/api/assets/media-fixture",
	mimeType: "image/svg+xml",
	sizeBytes: 100,
	description: "A garden",
	people: ["John"],
	tags: ["green"],
	requestedPrompt: "Original requested prompt",
	generationPrompt: "Submitted generator prompt",
	canRegenerate: true,
	source: "tool",
}
let revision = 1,
	failRename = true,
	failTools = true,
	failMetadata = true,
	failRegenerate = true,
	recalls = 0,
	subscriptions = 0,
	deletedMedia = false,
	releasePlayback,
	holdRename = false,
	releaseRename
const updates = [],
	enqueues = [],
	starts = [],
	regenerations = [],
	audio = [],
	contextReads = []
const contextCounts = []
let countedTokens = null
let holdCount = false,
	releaseCount
const settings = {
	defaultModel: "fixture-model",
	reasoningLevels: ["low", "high"],
	defaultReasoningEffort: "high",
	mcpServers: [],
}
let reportedModelContexts = { "fixture-model": 10000 }
const snapshot = {
	capturedAt: Date.now(),
	runId: "snapshot-run",
	requestIndex: 2,
	template: { kind: "jinja", path: "model.jinja", sha256: "abc123" },
	memoryOmissions: [{ id: "omitted", reason: "budget" }],
	request: {
		model: "fixture-model",
		temperature: 0.7,
		messages: [
			{ role: "system", content: "Exact system context" },
			{
				role: "user",
				content: [
					{ type: "text", text: "Exact user context\nSecond line" },
					{ type: "image_url", image_url: { url: "data:image/png;base64,fixture" } },
					{ type: "text", text: "Rich context", language: "en" },
				],
				name: "source-user",
			},
		],
		tools: [{ type: "function", function: { name: "example" } }],
	},
}
const browser = fixture.browser
try {
	const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } }),
		errors = []
	page.on("pageerror", (error) => errors.push(error.message))
	await page.addInitScript(() => {
		window.notifications = []
		window.notificationPermissions = 0
		window.Notification = class {
			static permission = "default"
			static async requestPermission() {
				window.notificationPermissions++
				this.permission = "granted"
				return "granted"
			}
			constructor(title, options) {
				window.notifications.push({ title, ...options })
			}
		}
	})
	await page.route("**/generated/notifications.min.js", (route) =>
		route.fulfill({
			contentType: "application/javascript",
			body: `
		export async function enableBrowserPush(user, permission) { if(await permission !== 'granted') throw new Error('Permission denied'); localStorage.setItem('clara.push.enabled.'+user,'true') }
		export async function syncBrowserPush() {}
		export async function disableBrowserPush(user) { localStorage.removeItem('clara.push.enabled.'+user) }
	`,
		}),
	)
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		socket.send(JSON.stringify({ type: "hello", instance: "controls-instance" }))
		socket.onMessage((data) => {
			const request = JSON.parse(data)
			if (request.type === "subscribe" && request.channel === "activity") subscriptions++
		})
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({ authenticated: true, activeUserId: "fixture", users: [{ id: "fixture", label: "Fixture" }] })
		if (path === "/api/settings") return json(settings)
		if (path === "/api/settings/device") {
			Object.assign(settings, request.postDataJSON())
			return json({ ok: true })
		}
		if (path === "/api/health")
			return json({
				llm: { ok: true, models: ["fixture-model", "other-model"], modelContexts: reportedModelContexts },
			})
		if (path === "/api/skills") return json([])
		if (path === "/api/sessions/new-controls-chat")
			return json({ ...session, id: "new-controls-chat", name: "New chat" })
		if (path === "/api/sessions/new-controls-chat/messages") return json([])
		if (path === "/api/sessions/new-controls-chat/reactions") return json({})
		if (path === "/api/sessions") {
			if (method === "POST") return json({ ...session, id: "new-controls-chat", name: "New chat" }, 201)
			const archived = url.searchParams.get("archived") === "1"
			return json([
				...(!!session.archived_at === archived
					? [
							session.locked
								? { ...session, name: "Private chat", latest_message: null }
								: { ...session, unread: true, latest_message: "Latest reply preview" },
						]
					: []),
			])
		}
		if (path === "/api/sessions/controls-chat") {
			if (method === "PUT") {
				const patch = request.postDataJSON()
				updates.push(patch)
				if (patch.name && failRename) return json({ message: "Rename interrupted" }, 503)
				if (patch.advanced_tools_enabled && failTools) return json({ message: "Tool setting interrupted" }, 503)
				if ("archived" in patch) session.archived_at = patch.archived ? Date.now() : null
				Object.assign(session, Object.fromEntries(Object.entries(patch).filter(([key]) => key !== "archived")))
				if (patch.name && holdRename) {
					const saved = { ...session }
					await new Promise((resolve) => (releaseRename = resolve))
					return json(saved)
				}
			}
			if (method === "DELETE") return json({ ok: true })
			return json(session.locked ? { ...session, name: "Private chat" } : session)
		}
		if (path === "/api/sessions/controls-chat/privacy") {
			if (method === "POST") {
				assert.equal(request.postDataJSON().password, "fixture-password")
				session.private = true
			} else session.private = false
			return json(session)
		}
		if (path === "/api/sessions/controls-chat/unlock") {
			if (method === "DELETE") session.locked = true
			else {
				if (request.postDataJSON().password !== "fixture-password")
					return json({ message: "Incorrect chat password" }, 403)
				session.locked = false
			}
			return json(session.locked ? { ...session, name: "Private chat" } : session)
		}
		if (path === "/api/sessions/controls-chat/messages") {
			if (method === "PUT") {
				messages = request.postDataJSON().messages
				revision++
				return json({ messages, reactions: {} })
			}
			if (method === "DELETE") {
				messages = []
				revision++
			}
			return json(messages)
		}
		if (path === "/api/sessions/controls-chat/reactions") return json({})
		if (path.endsWith("/read")) return json({ read: [], session })
		if (path === "/api/sessions/controls-chat/context") {
			if (method === "POST") {
				recalls++
				return recalls === 1 ? json({ message: "Recall temporarily unavailable" }, 503) : json({ ok: true })
			}
			if (url.searchParams.get("count") === "only") {
				contextCounts.push(path)
				if (holdCount)
					await new Promise((resolve) => {
						releaseCount = resolve
					})
				return json({
					count: {
						tokens: countedTokens,
						model: "physical-model",
						contextWindow: 128000,
						capturedAt: Date.now(),
						...(countedTokens === null
							? { error: "Load the selected model to count its context tokens" }
							: {}),
					},
				})
			}
			contextReads.push({
				source: url.searchParams.get("source"),
				temperature: url.searchParams.get("temperature"),
			})
			return json({ snapshot })
		}
		if (path === "/api/chat/queue") {
			if (method === "POST") {
				const body = request.postDataJSON()
				enqueues.push(body)
				if (body.retryId) return json({ ok: true }, 202)
				messages.push(
					{ id: messages.length + 10, request_id: body.requestId, role: "user", content: body.content },
					{ id: messages.length + 11, role: "assistant", content: text("Agent reply") },
				)
				revision++
				return json({ message: { sessionId: session.id } }, 202)
			}
			return json({ messages: [], run: null, historyRevision: String(revision) })
		}
		if (path === "/api/chat/steer") return json({ message: "No active run" }, 404)
		if (path === "/api/chat") {
			if (method === "GET") return route.fulfill({ status: 204 })
			const body = request.postDataJSON()
			starts.push(body)
			const id = messages.length + 20
			messages.push({ id, role: "assistant", content: text("New thought reply") })
			revision++
			return route.fulfill({
				headers: {
					"content-type": "application/x-ndjson",
					"x-assistant-message-id": String(id),
					"x-chat-run-id": "new-thought-" + id,
				},
				body:
					JSON.stringify({ type: "context", usage: { totalTokens: 123 } }) +
					"\n" +
					JSON.stringify({ type: "text", text: "New thought reply" }) +
					'\n{"type":"stream_end"}\n',
			})
		}
		if (path === "/api/media/media-fixture") {
			if (method === "PATCH") {
				const patch = request.postDataJSON()
				if (failMetadata) return json({ message: "Metadata interrupted" }, 503)
				Object.assign(asset, patch)
				return json(asset)
			}
			if (method === "DELETE") {
				deletedMedia = true
				return json({ ok: true })
			}
			return json(asset)
		}
		if (path === "/api/media/media-fixture/regenerate") {
			regenerations.push(request.postDataJSON().requestId)
			if (failRegenerate) return json({ message: "Regeneration interrupted" }, 503)
			return json({ id: "new-generation", status: "queued" })
		}
		if (path === "/api/display") {
			assert.equal(request.postDataJSON().asset_id, asset.id)
			return json({ ok: true })
		}
		if (path === "/api/audio/playback") {
			audio.push({ method, body: method === "POST" ? request.postDataJSON() : null })
			if (method === "POST")
				await new Promise((resolve) => {
					releasePlayback = resolve
				})
			else releasePlayback?.()
			return json({ ok: true })
		}
		if (path === "/api/assets/media-fixture")
			return route.fulfill({
				contentType: "image/svg+xml",
				body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="green"/></svg>',
			})
		if (path === "/api/assets/audio-fixture")
			return route.fulfill({ contentType: "audio/wav", body: Buffer.alloc(44) })
		return json({ message: "Unhandled fixture route: " + path }, 404)
	})
	await page.goto(base + "/chat?session=controls-chat")
	const controls = page.locator(".chat-controls"),
		dialog = page.locator(".chat-control-dialog"),
		history = page.locator(".chat-history"),
		counter = page.locator(".chat-context-counter"),
		counterText = async (expected) => {
			await page.waitForFunction(
				(expected) => document.querySelector(".chat-context-counter")?.textContent.trim() === expected,
				expected,
			)
		}
	await history.getByText("Private transcript sentinel", { exact: true }).waitFor()
	await counter.waitFor({ state: "visible" })
	await counterText("— / 10k")
	assert.equal(await controls.locator(":scope > button:visible").count(), 2)
	assert.equal(await controls.getByRole("combobox", { name: "Reasoning level", exact: true }).isVisible(), false)
	assert.ok(subscriptions > 0)
	await page.getByText("Memories could not be prepared:", { exact: false }).waitFor()
	await page.getByRole("button", { name: "Retry memories", exact: true }).click()
	await page.getByText("Memories could not be prepared:", { exact: false }).waitFor({ state: "hidden" })
	assert.equal(recalls, 2)
	const open = async (name) => {
		await controls.getByRole("button", { name: "Chat options", exact: true }).click()
		await controls.getByRole("button", { name, exact: true }).click()
	}
	await open("Chat settings")
	await dialog.getByText("No context usage reported yet", { exact: true }).waitFor()
	const contextDetail = async (contextSize, modelContexts, brain = "normal", tokens = 1024) => {
		settings.contextSize = contextSize
		settings.innerVoiceModel = "inner-model"
		session.chat_brain = brain
		reportedModelContexts = modelContexts
		await page.evaluate(
			async ({ contextSize, modelContexts, brain, tokens }) => {
				const { default: Alpine } = await import("/vendor/alpine.min.js")
				const chat = Alpine.$data(document.querySelector(".chat-workspace"))
				chat.settings = { ...chat.settings, contextSize, innerVoiceModel: "inner-model" }
				chat.modelContexts = modelContexts
				chat.session = { ...chat.session, chat_brain: brain }
				chat.contextUsage = tokens === null ? null : { totalTokens: tokens }
				chat.contextMeasurement = null
			},
			{ contextSize, modelContexts, brain, tokens },
		)
	}
	await contextDetail(4096, { "fixture-model": 10000 })
	await dialog.getByText("1,024 of 4,096 tokens", { exact: true }).waitFor()
	await counterText("1k / 4.1k · 25%")
	await contextDetail(200000, { "fixture-model": 128000 }, "normal", 42000)
	await counterText("42k / 128k · 33%")
	await contextDetail(10000, { "fixture-model": 10000 }, "normal", 12500)
	await counterText("12.5k / 10k · 125%")
	await contextDetail(20000, { "fixture-model": 10000 })
	await dialog.getByText("1,024 of 10,000 tokens", { exact: true }).waitFor()
	await contextDetail(4096, {})
	await dialog.getByText("1,024 of 4,096 tokens", { exact: true }).waitFor()
	await contextDetail(0, { "fixture-model": 10000 })
	await dialog.getByText("1,024 of 10,000 tokens", { exact: true }).waitFor()
	await contextDetail(0, { "fixture-model": 10000, "inner-model": 2048 }, "subconscious")
	await dialog.getByText("1,024 of 2,048 tokens", { exact: true }).waitFor()
	await counterText("1k / 2k · 50%")
	await contextDetail(0, {}, "normal", 0)
	await dialog.getByText("0 tokens", { exact: true }).waitFor()
	await counterText("0")
	await contextDetail(0, {}, "normal", null)
	await dialog.getByText("No context usage reported yet", { exact: true }).waitFor()
	await counterText("—")
	await dialog.getByRole("slider", { name: "Temperature", exact: true }).fill("1.25")
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.chatTemperature.v2")), "1.25")
	assert.equal(await page.evaluate(() => window.notificationPermissions), 0)
	await dialog.getByRole("button", { name: "Enable notifications", exact: true }).click()
	assert.equal(await page.evaluate(() => window.notificationPermissions), 1)
	await dialog.getByRole("combobox", { name: "Reasoning level", exact: true }).selectOption("low")
	await page.waitForFunction(() => document.querySelector('[aria-label="Reasoning level"]').value === "low")
	assert.equal(session.reasoning_effort, "low")
	await dialog.getByRole("button", { name: "Enable file writes and shell", exact: true }).click()
	await dialog.getByText("Tool setting interrupted", { exact: true }).waitFor()
	assert.equal(session.advanced_tools_enabled, false)
	failTools = false
	await dialog.getByRole("button", { name: "Enable file writes and shell", exact: true }).click()
	await dialog.getByRole("button", { name: "Disable file writes and shell", exact: true }).waitFor()
	assert.equal(session.advanced_tools_enabled, true)
	await dialog.getByRole("button", { name: "Close chat dialog", exact: true }).click()
	await open("Archive chat")
	await page.waitForFunction(() => document.querySelector('textarea[aria-label="Message"]').disabled)
	assert.equal(await page.getByRole("textbox", { name: "Message", exact: true }).isDisabled(), true)
	await open("Unarchive chat")
	await page.waitForFunction(() => !document.querySelector('textarea[aria-label="Message"]').disabled)
	await open("Rename")
	await dialog.getByRole("textbox", { name: "Chat name", exact: true }).fill("Renamed chat")
	await dialog.getByRole("button", { name: "Save name", exact: true }).click()
	await dialog.getByText("Rename interrupted", { exact: true }).waitFor()
	assert.equal(await dialog.getByRole("textbox", { name: "Chat name", exact: true }).inputValue(), "Renamed chat")
	failRename = false
	await dialog.getByRole("button", { name: "Save name", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page
		.locator(".chat-menu")
		.getByRole("link", { name: /Renamed chat/ })
		.waitFor()
	assert.equal(await page.locator('.chat-menu [aria-label="Unread replies"]').count(), 1)
	await page.getByRole("button", { name: "Close menu", exact: true }).click()
	await contextDetail(200000, { [settings.defaultModel]: 128000 }, "normal", 42000)
	await counterText("42k / 128k · 33%")
	await page.getByRole("textbox", { name: "Message", exact: true }).fill("An unsent draft")
	await counterText("42k / 128k · 33%")
	await page.getByRole("textbox", { name: "Message", exact: true }).fill("")
	assert.equal(contextReads.length, 0, "Automatic counts do not download private context snapshots")
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		const box = await counter.boundingBox()
		assert.ok(box.x >= 0 && box.x + box.width <= width)
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
		assert.ok(await page.locator(".system-summary").evaluate((button) => button.scrollWidth <= button.clientWidth))
		if (width <= 390) await page.screenshot({ path: `/tmp/clara-chat-context-${width}.png` })
	}
	await contextDetail(0, {}, "normal", null)
	await counter.click()
	await dialog.getByText("Load the selected model to count its context tokens", { exact: true }).waitFor()
	countedTokens = 4321
	await dialog.getByRole("button", { name: "Refresh count", exact: true }).click()
	await dialog.getByText(/4,321 of 128,000 tokens · physical-model/).waitFor()
	await counterText("4.3k / 128k · 3%")
	assert.match(await counter.getAttribute("title"), /Prepared input for physical-model/)
	const measuredCalls = contextCounts.length
	await page.waitForTimeout(1200)
	assert.equal(contextCounts.length, measuredCalls, "Polling must reuse an unchanged measured count")
	assert.equal(
		await page.evaluate(async () => {
			const { default: Alpine } = await import("/vendor/alpine.min.js")
			const chat = Alpine.store("chatView").current,
				previous = chat.historyRevision
			chat.historyRevision = previous + "-changed"
			const text = chat.contextReadout.text
			chat.historyRevision = previous
			return text
		}),
		"—",
		"History changes invalidate the prepared measurement immediately",
	)
	countedTokens = null
	await contextDetail(0, {}, "normal", null)
	await dialog.getByRole("button", { name: "Inspect context", exact: true }).click()
	await dialog.getByText("Exact system context", { exact: true }).waitFor()
	assert.ok((await dialog.locator("pre").allTextContents()).includes("Exact user context\nSecond line"))
	assert.ok(
		(await dialog.locator("pre").allTextContents()).includes(
			JSON.stringify({ type: "text", text: "Rich context", language: "en" }, null, 2),
		),
	)
	assert.ok((await dialog.innerText()).includes("data:image/png;base64,fixture"))
	assert.ok((await dialog.innerText()).includes("source-user"))
	assert.ok((await dialog.innerText()).includes("abc123"))
	await dialog.getByRole("combobox", { name: "Context source", exact: true }).selectOption("preview")
	await page.waitForTimeout(50)
	assert.deepEqual(contextReads.at(-1), { source: "preview", temperature: "1.25" })

	const [download] = await Promise.all([
		page.waitForEvent("download", { timeout: 5000 }),
		dialog.getByRole("button", { name: "Download JSON", exact: true }).click(),
	])
	assert.deepEqual(JSON.parse(await readFile(await download.path(), "utf8")), snapshot.request)

	await dialog.getByRole("button", { name: "Close chat dialog", exact: true }).click()
	await history.getByRole("button", { name: "Preview Garden", exact: true }).click()
	const media = page.locator(".chat-media-dialog")
	await media.getByRole("img").waitFor()
	assert.equal(await media.getByRole("img").count(), 1)
	assert.ok((await media.innerText()).includes("Original requested prompt"))
	await media.getByRole("button", { name: "Edit details", exact: true }).click()
	await media.getByRole("textbox", { name: "Filename", exact: true }).fill("Edited garden.svg")
	await media.getByRole("textbox", { name: "Tags", exact: true }).fill("one, with comma\ntwo")
	await media.getByRole("button", { name: "Save details", exact: true }).click()
	await media.getByText("Metadata interrupted", { exact: true }).waitFor()
	assert.equal(await media.getByRole("textbox", { name: "Filename", exact: true }).inputValue(), "Edited garden.svg")
	failMetadata = false
	await media.getByRole("button", { name: "Save details", exact: true }).click()
	await media.getByRole("button", { name: "Edit details", exact: true }).waitFor()
	assert.deepEqual(asset.tags, ["one, with comma", "two"])
	await media.getByRole("button", { name: "Regenerate with new seed", exact: true }).click()
	await media.getByText("Regeneration interrupted", { exact: true }).waitFor()
	failRegenerate = false
	await media.getByRole("button", { name: "Regenerate with new seed", exact: true }).click()
	await media.getByText("Regeneration queued. The original is unchanged.", { exact: true }).waitFor()
	assert.equal(regenerations[0], regenerations[1])
	await media.getByRole("button", { name: "Show on display", exact: true }).click()
	await media.getByText("Shown on display.", { exact: true }).waitFor()
	assert.ok(
		(await media.getByRole("link", { name: "Download", exact: true }).getAttribute("href")).includes("download=1"),
	)
	await media.getByRole("button", { name: "Delete", exact: true }).click()
	assert.equal(deletedMedia, false)
	await media.getByRole("button", { name: "Cancel", exact: true }).click()
	await media.getByRole("button", { name: "Delete", exact: true }).click()
	await media.getByRole("button", { name: "Delete file", exact: true }).click()
	await media.waitFor({ state: "hidden" })
	assert.equal(deletedMedia, true)
	await history.getByRole("button", { name: "Play on Clara", exact: true }).click()
	await history.getByRole("button", { name: "Stop on Clara", exact: true }).click()
	assert.equal(audio[0].body.assetId, "audio-fixture")
	assert.equal(audio[1].method, "DELETE")
	assert.equal(
		await history.getByRole("link", { name: "song.wav", exact: true }).getAttribute("download"),
		"song.wav",
	)
	await open("Make private")
	await dialog.getByRole("textbox", { name: "Chat password", exact: true }).fill("fixture-password")
	await dialog.getByRole("textbox", { name: "Confirm chat password", exact: true }).fill("fixture-password")
	await dialog.getByRole("button", { name: "Make private", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	assert.equal(session.private, true)
	await open("Lock")
	await history.waitFor({ state: "hidden" })
	assert.equal(await history.locator("clara-message").count(), 0)
	await open("Unlock")
	await page.waitForTimeout(1200)
	assert.equal(await dialog.isVisible(), true)
	await dialog.getByRole("textbox", { name: "Chat password", exact: true }).fill("wrong-fixture-password")
	await dialog.getByRole("button", { name: "Unlock", exact: true }).click()
	await dialog.getByText("Incorrect chat password", { exact: true }).waitFor()
	await dialog.getByRole("textbox", { name: "Chat password", exact: true }).fill("fixture-password")
	await dialog.getByRole("button", { name: "Unlock", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	await history.getByText("Private transcript sentinel", { exact: true }).waitFor()
	await open("Remove privacy")
	await dialog.getByRole("button", { name: "Remove privacy", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	assert.equal(session.private, false)
	countedTokens = 4321
	holdCount = true
	await open("Count context")
	while (!releaseCount) await page.waitForTimeout(10)
	session.private = true
	session.locked = true
	await dialog.waitFor({ state: "hidden" })
	await counter.waitFor({ state: "hidden" })
	releaseCount()
	holdCount = false
	countedTokens = null
	await page.waitForTimeout(50)
	assert.equal(await dialog.isVisible(), false, "A late count cannot reopen a locked chat")
	session.locked = false
	session.private = false
	await history.getByText("Private transcript sentinel", { exact: true }).waitFor()
	await open("Inspect context")
	await dialog.getByText("Exact system context", { exact: true }).waitFor()
	session.private = true
	session.locked = true
	await dialog.waitFor({ state: "hidden" })
	await history.waitFor({ state: "hidden" })
	assert.equal(await history.locator("clara-message").count(), 0)
	session.locked = false
	session.private = false
	await history.getByText("Private transcript sentinel", { exact: true }).waitFor()
	const input = page.getByRole("textbox", { name: "Message", exact: true })
	await input.fill("Uses selected persona")
	await input.press("Enter")
	await history.locator("clara-message").getByText("Agent reply", { exact: true }).waitFor()
	assert.equal(enqueues.at(-1).agentId, "persona")
	assert.equal(enqueues.at(-1).temperature, 1.25)
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" })
	})
	await page.getByRole("button", { name: "New thought", exact: true }).click()
	await history.getByText("New thought reply", { exact: true }).waitFor()
	await counterText("123")
	assert.equal(starts.at(-1).agentId, "persona")
	assert.equal(starts.at(-1).temperature, 1.25)
	assert.equal((await page.evaluate(() => window.notifications)).length, 1)
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" })
		document.dispatchEvent(new Event("visibilitychange"))
	})
	await page.reload()
	await history.getByText("Agent reply", { exact: true }).waitFor()
	await counterText("123")
	await page.evaluate(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		const setItem = Storage.prototype.setItem
		try {
			Storage.prototype.setItem = function (key, value) {
				if (key.startsWith("clara-ui-context:")) throw Error("Browser storage unavailable")
				return setItem.call(this, key, value)
			}
			Alpine.store("chatView").current.rememberContextUsage({ totalTokens: 321 })
		} finally {
			Storage.prototype.setItem = setItem
		}
	})
	await counterText("321")
	// A remote lock also wins over a write response already in flight.
	await open("Rename")
	await dialog.getByRole("textbox", { name: "Chat name", exact: true }).fill("Pending private name")
	holdRename = true
	await dialog.getByRole("button", { name: "Save name", exact: true }).click()
	while (!releaseRename) await page.waitForTimeout(10)
	session.private = true
	session.locked = true
	await dialog.waitFor({ state: "hidden" })
	await history.waitFor({ state: "hidden" })
	await counter.waitFor({ state: "hidden" })
	releaseRename()
	await page.waitForTimeout(100)
	assert.equal(await history.locator("clara-message").count(), 0)
	assert.equal(await dialog.isVisible(), false)
	session.locked = false
	session.private = false
	await history.getByText("Agent reply", { exact: true }).waitFor()
	await counter.waitFor({ state: "visible" })
	const options = controls.locator(".chat-options-menu"),
		toggle = controls.getByRole("button", { name: "Chat options", exact: true })
	await toggle.click()
	await options.waitFor({ state: "visible" })
	let bounds = await options.boundingBox()
	const trigger = await toggle.boundingBox()
	assert.ok(bounds.width < page.viewportSize().width && bounds.x >= 0)
	assert.ok(
		Math.abs(bounds.y - trigger.y - trigger.height - 4) < 1,
		"options open beside the button instead of at the bottom of the page",
	)
	await page.screenshot({ path: "/tmp/clara-chat-options-desktop.png" })
	await page.keyboard.press("Escape")
	assert.equal(await options.isVisible(), false)
	assert.equal(await toggle.evaluate((button) => button === document.activeElement), true)
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-chat-minimal-mobile.png" })
	await toggle.click()
	await options.waitFor({ state: "visible" })
	bounds = await options.boundingBox()
	assert.ok(bounds.x >= 8 && bounds.x + bounds.width <= 382)
	assert.ok(bounds.width <= 374 && bounds.y + bounds.height <= 836)
	const mobileTrigger = await toggle.boundingBox()
	assert.ok(Math.abs(bounds.y - mobileTrigger.y - mobileTrigger.height - 4) < 1)
	for (const button of await options.getByRole("button").all()) assert.ok((await button.boundingBox()).height >= 44)
	await page.screenshot({ path: "/tmp/clara-chat-options-mobile.png" })
	for (let i = 0; i < 12; i++) {
		await page.keyboard.press("Tab")
		// Native modal dialogs can cycle through browser chrome, never the background page.
		assert.equal(
			await options.evaluate(
				(menu) =>
					menu.matches(":modal") &&
					(menu.contains(document.activeElement) || document.activeElement === document.body),
			),
			true,
		)
	}
	await options.getByRole("button", { name: "Close chat options", exact: true }).focus()
	await page.evaluate(() => document.querySelector('textarea[aria-label="Message"]').focus())
	assert.equal(await options.evaluate((menu) => menu.contains(document.activeElement)), true)
	await page.mouse.click(10, 10)
	assert.equal(await options.isVisible(), false)
	await open("Clear messages")
	await dialog.getByText("Clear all messages in this chat?", { exact: true }).waitFor()
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
	await open("Clear messages")
	await dialog.getByRole("button", { name: "Clear messages", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	await counterText("—")
	assert.equal(await page.evaluate(() => localStorage.getItem("clara-ui-context:controls-chat")), null)
	await open("Delete chat")
	await dialog.getByText("Delete this chat and its messages?", { exact: true }).waitFor()
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
	await page.setViewportSize({ width: 390, height: 400 })
	await toggle.click()
	await options.waitFor({ state: "visible" })
	bounds = await options.boundingBox()
	assert.ok(bounds.y >= 8 && bounds.y + bounds.height <= 392)
	await options.getByRole("button", { name: "Delete chat", exact: true }).scrollIntoViewIfNeeded()
	await page.keyboard.press("Escape")
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
	const newChat = controls.getByRole("button", { name: "New chat", exact: true })
	const newChatBounds = await newChat.boundingBox(),
		optionsBounds = await toggle.boundingBox()
	assert.ok(newChatBounds.width >= 44 && newChatBounds.height >= 44)
	assert.ok(newChatBounds.x + newChatBounds.width <= optionsBounds.x)
	await newChat.click()
	await page.waitForURL("**/chat?session=new-controls-chat")
	await counterText("—")
	await page.goto(base + "/more")
	await page.getByRole("heading", { name: "More", exact: true }).waitFor()
	await counter.waitFor({ state: "hidden" })
	countedTokens = 7654
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.locator(".chat-session-options summary").first().click()
	const inactiveUrl = page.url(),
		activeId = await page.evaluate(() => localStorage.getItem("clara.activeSessionId"))
	await page
		.locator(".chat-session-options[open]")
		.getByRole("button", { name: "Count context", exact: true })
		.click()
	await dialog.getByText(/7,654 of 128,000 tokens · physical-model/).waitFor()
	assert.equal(page.url(), inactiveUrl)
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.activeSessionId")), activeId)
	await dialog.getByRole("button", { name: "Close chat dialog", exact: true }).click()
	assert.deepEqual(errors, [])
	console.log(
		"PASS: session management and privacy; remote lock clears transcript and inspector; settings, reasoning, advanced tools; context source/export; recall retry; live subscription; notifications; media metadata/retry, regenerate idempotency, display and delete; host audio/download; persona and temperature forwarding; mobile layout.",
	)
} catch (error) {
	console.error(error.message)
	for (const context of browser.contexts())
		for (const page of context.pages()) {
			console.error((await page.locator(".chat-control-dialog").innerText()).slice(-1600))
			await page.screenshot({ path: "/tmp/clara-controls-failure.png" })
		}
	throw error
} finally {
	await fixture.close()
}
