/* global document, window */
import { chromium } from "playwright-core"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
const { listen } = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"))
const browser = await chromium.launch({ headless: true })
try {
	const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
	const page = await context.newPage(),
		errors = [],
		focuses = [],
		modes = [],
		lists = [],
		statusReads = []
	let owner = null,
		failWrite = true,
		failList = false,
		foreign = false,
		loseResponse = false,
		sockets = [],
		frame = 0,
		profile = "fixture",
		holdStatus = false,
		releaseStatus
	const sessions = [
		{ id: "first", name: "First", listening_mode: "disabled", locked: false },
		{ id: "second", name: "Second", listening_mode: "disabled", locked: false },
	]
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error("UI error:", error.message)
	})
	page.setDefaultTimeout(15000)
	await page.addInitScript(() => {
		window.fixtureHidden = false
		Object.defineProperty(document, "visibilityState", { get: () => (window.fixtureHidden ? "hidden" : "visible") })
	})
	await page.clock.install()
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		sockets.push(socket)
		socket.send(JSON.stringify({ type: "hello", instance: "voice-fixture" }))
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method()
		const json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: profile, users: [] })
		if (path === "/api/settings") return json({ defaultModel: "fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { models: ["fixture"] } })
		if (path === "/api/sessions") {
			lists.push(url.search)
			if (url.searchParams.has("listening") && profile !== "fixture") return json([])
			if (url.searchParams.has("listening"))
				return failList
					? json({ message: "offline" }, 503)
					: json(
							sessions
								.filter((s) => s.listening_mode !== "disabled" && !s.locked && !s.archived_at)
								.slice(0, 1),
						)
			return json(url.searchParams.has("archived") ? [] : sessions)
		}
		const session = sessions.find((s) => path === "/api/sessions/" + s.id)
		if (session) {
			if (method !== "GET") {
				const mode = request.postDataJSON().listening_mode
				modes.push(mode)
				if (failWrite) return json({ message: "Preference unavailable" }, 503)
				for (const row of sessions) row.listening_mode = row === session ? mode : "disabled"
				if (loseResponse) {
					loseResponse = false
					return json({ message: "Response interrupted" }, 503)
				}
			}
			return json(session)
		}
		if (path === "/api/audio/voice/focus") {
			const body = request.postDataJSON()
			focuses.push(body)
			if (body.sessionId === null) {
				if (owner?.clientId === body.clientId) owner = null
			} else if (!owner || owner.clientId === body.clientId || body.claim) owner = body
			return json({ accepted: true })
		}
		if (path === "/api/audio/voice") {
			statusReads.push({
				sessionId: url.searchParams.get("sessionId"),
				clientId: url.searchParams.get("clientId"),
			})
			const response = owner
				? {
						phase: owner.paused ? "paused" : "recording",
						partial: foreign ? "Foreign microphone sentinel" : "Live microphone sentinel",
						owned: !foreign,
						sessionId: owner.sessionId,
						clientId: owner.clientId,
						mode: sessions.find((s) => s.id === owner.sessionId).listening_mode,
						wakeDetected: false,
					}
				: { phase: "disabled", owned: false, partial: "", sessionId: null, clientId: null }
			if (holdStatus) {
				holdStatus = false
				await new Promise((resolve) => {
					releaseStatus = resolve
				})
			}
			return json(response)
		}
		if (path.endsWith("/context")) return json({ ok: true })
		if (path.endsWith("/reactions")) return json({})
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		if (path === "/api/system/metrics")
			return json({ sampledAt: 1, subconsciousActive: false, gpus: [], ram: { loadPercent: 10 } })
		return json([])
	})
	await page.goto("http://" + listen + "/chat?session=first")
	await page.waitForFunction(
		() =>
			document.querySelector(".chat-composer textarea") &&
			!document.querySelector(".chat-composer textarea").disabled,
	)
	assert.equal(focuses.length, 0)
	await page.getByRole("button", { name: "Chat options", exact: true }).click()
	await page.getByRole("button", { name: "Chat settings", exact: true }).click()
	const dialog = page.locator(".chat-control-dialog"),
		mode = dialog.getByRole("combobox", { name: "Wake word", exact: true })
	await mode.selectOption("wake")
	await dialog.getByText("Preference unavailable", { exact: true }).waitFor()
	assert.equal(await mode.inputValue(), "disabled")
	assert.equal(focuses.length, 0)
	failWrite = false
	await mode.selectOption("wake")
	await page.waitForFunction(() => document.querySelector('[aria-label="Wake word"]').value === "wake")
	await page.waitForFunction(
		() => document.querySelector(".voice-preview").textContent === "Live microphone sentinel",
	)
	assert.equal(owner.sessionId, "first")
	assert.equal(owner.claim, true)
	loseResponse = true
	await mode.selectOption("always-on")
	await page.waitForFunction(() => document.querySelector('[aria-label="Wake word"]').value === "always-on")
	await page.waitForFunction(
		() =>
			document.querySelector('[aria-label="Wake word"]').value === "always-on" &&
			!document.querySelector('[aria-label="Wake word"]').disabled,
	)
	assert.equal(await dialog.getByText("Response interrupted", { exact: true }).isVisible(), false)
	await dialog.getByRole("button", { name: "Close chat dialog", exact: true }).click()
	await page.getByRole("button", { name: "Pause listening", exact: true }).click()
	await page.getByRole("button", { name: "Resume listening", exact: true }).waitFor()
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.voicePaused:first")), "true")
	await page.clock.fastForward(5001)
	await page.waitForTimeout(50)
	assert.equal(focuses.at(-1).paused, true)
	assert.equal(focuses.at(-1).claim, false)
	const preferenceWrites = modes.length
	await page.evaluate(() => {
		window.fixtureHidden = true
		document.dispatchEvent(new Event("visibilitychange"))
	})
	await page.waitForFunction(() => document.querySelector(".voice-preview").textContent === "")
	assert.equal(focuses.at(-1).sessionId, null)
	await page.evaluate(() => {
		window.fixtureHidden = false
		document.dispatchEvent(new Event("visibilitychange"))
	})
	await page.getByRole("button", { name: "Resume listening", exact: true }).waitFor()
	assert.equal(owner.paused, true)
	assert.equal(modes.length, preferenceWrites)
	await page.getByRole("button", { name: "Resume listening", exact: true }).click()
	await page.getByRole("button", { name: "Pause listening", exact: true }).waitFor()
	await page.getByText("Live microphone sentinel", { exact: true }).waitFor()
	for (const [id, peak] of [
		["input", 0.5],
		["output", 0.25],
	])
		sockets.at(-1).send(JSON.stringify({ type: "level", id, seq: ++frame, peak, available: true }))
	await page.waitForFunction(
		() => document.querySelector('[aria-label="Clara microphone level"]').getAttribute("aria-valuenow") === "-6",
	)
	await page.waitForFunction(
		() => document.querySelector('[aria-label="Clara playback level"]').getAttribute("aria-valuenow") === "-12",
	)
	await page.setViewportSize({ width: 320, height: 740 })
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
	await page.screenshot({ path: "/tmp/clara-ui-voice-mobile.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.evaluate(async () => {
		const helpers = await import("/generated/client.min.js")
		window.stopFixtureAudio = helpers.registerStreamingAudio({
			fftSize: 1024,
			getFloatTimeDomainData: (values) => values.fill(0.75),
		})
	})
	await page.waitForFunction(
		() => document.querySelector('[aria-label="Clara playback level"]').getAttribute("aria-valuenow") === "-2",
	)
	await page.evaluate(() => window.stopFixtureAudio())
	await page.clock.fastForward(1100)
	await page.clock.runFor(1000)
	assert.equal(
		await page.getByRole("meter", { name: "Clara playback level", exact: true }).getAttribute("aria-valuenow"),
		"-60",
	)
	assert.equal(
		await page.getByRole("meter", { name: "Clara microphone level", exact: true }).getAttribute("aria-valuenow"),
		"-60",
	)
	foreign = true
	await page.waitForFunction(() => document.querySelector(".voice-preview").textContent === "")
	assert.equal(await page.getByText("Foreign microphone sentinel", { exact: true }).count(), 0)
	foreign = false
	await page.waitForFunction(
		() => document.querySelector(".voice-preview").textContent === "Live microphone sentinel",
	)
	failList = true
	await page.evaluate(() => window.dispatchEvent(new Event("chat-sessions-changed")))
	await page.clock.fastForward(5001)
	await page.waitForTimeout(50)
	assert.equal(owner.sessionId, "first")
	failList = false
	sessions[0].locked = true
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction(() => document.querySelector(".voice-preview").textContent === "")
	await page.waitForTimeout(100)
	assert.equal(focuses.at(-1).sessionId, null)
	sessions[0].locked = false
	await page.reload()
	await page.getByRole("button", { name: "Pause listening", exact: true }).waitFor()
	// Browsing another chat keeps the original listening target without exposing its transcript.
	await page.goto("http://" + listen + "/chat?session=second")
	await page.waitForTimeout(300)
	assert.equal(owner.sessionId, "first")
	assert.equal(await page.locator(".voice-preview").textContent(), "")
	await page.clock.runFor(600)
	assert.equal(statusReads.filter((read) => read.clientId === owner.clientId).length, 0)
	await page.getByRole("button", { name: "Chat options", exact: true }).click()
	await page.getByRole("button", { name: "Enable listening on this chat", exact: true }).click()
	await page.getByRole("button", { name: "Disable listening on this chat", exact: true }).waitFor()
	assert.equal(sessions[0].listening_mode, "disabled")
	assert.equal(owner.sessionId, "second")
	await page.getByRole("button", { name: "Disable listening on this chat", exact: true }).click()
	await page.getByRole("button", { name: "Enable listening on this chat", exact: true }).waitFor()
	assert.equal(owner, null)
	await page.getByRole("button", { name: "Enable listening on this chat", exact: true }).click()
	await page.getByRole("button", { name: "Disable listening on this chat", exact: true }).waitFor()
	holdStatus = true
	await page.clock.runFor(300)
	assert.ok(releaseStatus)
	profile = "other"
	await page.evaluate(() => window.dispatchEvent(new Event("clara-authenticated")))
	await page.waitForFunction(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		return Alpine.store("voice").profile === "other"
	})
	releaseStatus()
	await page.clock.runFor(300)
	assert.equal(await page.locator(".voice-preview").textContent(), "")
	assert.equal(sessions[1].listening_mode, "always-on")
	for (const id of new Set(focuses.map((f) => f.clientId))) {
		const sequence = focuses.filter((f) => f.clientId === id).map((f) => f.sequence)
		assert.deepEqual(
			sequence,
			sequence.map((_, i) => i + 1),
		)
	}
	assert.ok(lists.filter((s) => !s.includes("listening")).every((s) => new URLSearchParams(s).get("limit") === "10"))
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: saved voice modes and failed-write recovery; foreground lease, monotonic sequences, pause persistence, heartbeat and hide release; owned live transcripts, privacy/profile clearing, stale-poll isolation, cross-chat selection; host and browser meters; bounded sidebar reads and phone layout.",
	)
} finally {
	await browser.close()
}
