/* global document,window,innerWidth */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture()
try {
	const context = await fixture.browser.newContext({ viewport: { width: 390, height: 844 } }),
		page = await context.newPage(),
		errors = [],
		writes = [],
		memoryReads = []
	let profile = "user-1",
		failConfig = true,
		failSource = false,
		failWrite = false,
		loseReply = false,
		holdConfig = null
	const settings = {
		llmBaseUrl: "http://unused.invalid",
		llmApiKey: "",
		contextSize: 8192,
		defaultModel: "fixture",
		mcpServers: [],
		soulUpdate: { enabled: false },
		subconsciousEnabled: false,
		memoryContext: {
			enabled: true,
			user: { limit: 2, minScore: 0.35 },
			assistant: { limit: 4, minScore: 0.7 },
			timeoutMs: 1800,
		},
	}
	const configuration = {
		engine: "songya",
		store: "/fixture/memory",
		model: "fixture-embedding",
		base_url: "http://unused.invalid/embeddings",
		config: "/fixture/memory/songya.json",
		incomplete: true,
		owners: ["user-1", "clara"],
	}
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => errors.push(error.message))
	await page.addInitScript(() => {
		window.memoryDocument = crypto.randomUUID()
	})
	await context.route("http://127.0.0.1:8664/**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<h1>Isolated Songya administration</h1>" }),
	)
	await page.routeWebSocket("**/api/live/ws", (socket) =>
		socket.send(JSON.stringify({ type: "hello", instance: "songya-fixture" })),
	)
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			path = new URL(request.url()).pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({ authenticated: true, activeUserId: profile, users: [{ id: profile, label: profile }] })
		if (path === "/api/settings")
			return failSource ? json({ message: "Settings temporarily unavailable" }, 503) : json(settings)
		if (path === "/api/identity") return json({ soul: "# Soul", user: "# User", versions: { soul: 1, user: 1 } })
		if (path === "/api/sessions") return json([])
		if (path === "/api/memory/configuration") {
			memoryReads.push(path)
			const snapshot = { ...configuration },
				held = holdConfig
			if (held) {
				holdConfig = null
				held.captured?.()
				await new Promise((resolve) => {
					held.release = resolve
				})
			}
			return failConfig ? json({ message: "Songya configuration unavailable" }, 503) : json(snapshot)
		}
		if (path === "/api/settings/device") {
			assert.equal(request.headers()["x-clara-expected-user"], profile)
			const input = request.postDataJSON()
			assert.equal(Object.hasOwn(input, "memoryStore"), false)
			assert.equal(Object.hasOwn(input, "embeddingApiKey"), false)
			assert.equal(input.soulUpdate.enabled, false)
			assert.equal(input.subconsciousEnabled, false)
			writes.push(input)
			if (failWrite) return json({ message: "Recall write unavailable" }, 503)
			const result = JSON.parse(
				execFileSync(resolve(import.meta.dirname, "../../../.bin/core-test-owner"), ["--library", "settings"], {
					input: JSON.stringify({ id: 1, request: { op: "validate-device", value: input } }) + "\n",
					encoding: "utf8",
				}),
			).reply.value
			assert.equal(result.error, undefined)
			Object.assign(settings, result.result)
			return loseReply ? json({ message: "Recall reply interrupted" }, 503) : json({ ok: true })
		}
		if (path.startsWith("/api/memory/")) throw Error("Retired native memory API was called: " + path)
		return json({ message: "Isolated optional service unavailable" }, 503)
	})
	const base = `http://127.0.0.1:${fixture.port}`
	await page.goto(base + "/more")
	const memories = page
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: "Memories", exact: true })
	assert.equal(await memories.getAttribute("href"), "http://127.0.0.1:8664/")
	const popupEvent = context.waitForEvent("page")
	await memories.click()
	const popup = await popupEvent
	await popup.getByRole("heading", { name: "Isolated Songya administration", exact: true }).waitFor()
	assert.equal(await popup.evaluate(() => window.opener === null), true)
	assert.equal(new URL(page.url()).pathname, "/more")
	await popup.close()
	await page.goto(base + "/memory")
	await page.getByRole("heading", { name: "Memories", exact: true }).waitFor()
	assert.equal(
		await page.getByRole("link", { name: "Open Songya memory administration", exact: true }).getAttribute("href"),
		"http://127.0.0.1:8664/",
	)
	await page.getByRole("link", { name: "Settings", exact: true }).click()
	const section = page.getByRole("combobox", { name: "Settings section", exact: true }),
		sheet = page.getByRole("dialog", { name: "Memory settings", exact: true })
	const open = async () => {
		await section.selectOption("memory")
		await page.getByRole("button", { name: "Edit memory settings", exact: true }).click()
		await sheet.waitFor()
	}
	await open()
	await sheet.getByRole("alert").filter({ hasText: "Songya configuration unavailable" }).waitFor()
	const limit = sheet.getByRole("spinbutton", { name: "Memories per user message", exact: true }),
		score = sheet.getByRole("spinbutton", { name: "User message relevance threshold", exact: true }),
		timeout = sheet.getByRole("spinbutton", { name: "Recall timeout (ms)", exact: true }),
		enabled = sheet.getByRole("checkbox", { name: "Recall relevant memories automatically", exact: true }),
		save = sheet.getByRole("button", { name: "Save memory settings", exact: true })
	await limit.fill("0")
	await score.fill("-1")
	await timeout.fill("100")
	failConfig = false
	await sheet.getByRole("button", { name: "Retry memory configuration", exact: true }).click()
	await sheet.getByText("fixture-embedding", { exact: true }).waitFor()
	await sheet
		.getByText("Embedding configuration needs attention; readable settings and defaults are in use.", {
			exact: true,
		})
		.waitFor()
	assert.equal(await limit.inputValue(), "0")
	for (const label of [
		"Memory scope",
		"Memory collection",
		"Embedding API key",
		"Embedding model",
		"Memory revision prompt",
		"Memory review prompt",
		"Memory organization prompt",
	])
		assert.equal(await sheet.getByRole("textbox", { name: label, exact: true }).count(), 0)
	failWrite = true
	await save.click()
	await sheet.getByRole("alert").filter({ hasText: "Recall write unavailable" }).waitFor()
	assert.equal(await limit.inputValue(), "0")
	assert.ok(
		(await page.evaluate(() => sessionStorage.getItem("clara-ui-memory-settings:user-1"))).includes(
			'"memoryContextUserLimit":0',
		),
	)
	failWrite = false
	loseReply = true
	await save.click()
	await sheet.getByText("Memory settings recovered from the saved configuration.", { exact: true }).waitFor()
	assert.deepEqual(settings.memoryContext, {
		enabled: true,
		user: { limit: 0, minScore: -1 },
		assistant: { limit: 4, minScore: 0.7 },
		timeoutMs: 100,
	})
	assert.equal(settings.soulUpdate.enabled, false)
	assert.equal(settings.subconsciousEnabled, false)
	const accepted = writes.length
	await page.reload()
	await open()
	assert.equal(await limit.inputValue(), "0")
	assert.equal(writes.length, accepted, "Reload must never replay an accepted settings write")
	loseReply = false
	await enabled.uncheck()
	assert.equal(await limit.isDisabled(), true)
	await save.click()
	await sheet.getByText("Memory settings saved.", { exact: true }).waitFor()
	assert.equal(settings.memoryContext.enabled, false)
	await sheet.getByRole("button", { name: "Close memory settings", exact: true }).click()
	// Malformed saved work remains retained even when recovery storage cannot be written.
	await page.evaluate(() => {
		sessionStorage.setItem("clara-ui-memory-settings:user-1", "damaged saved recall draft")
		const original = Storage.prototype.setItem
		window.memoryStorageSetItem = original
		Storage.prototype.setItem = function (key, value) {
			if (key.startsWith("clara-ui-memory-settings:user-1:recovery:")) throw Error("Fixture quota")
			return original.call(this, key, value)
		}
	})
	await open()
	await sheet.getByRole("alert").filter({ hasText: "Saved settings draft could not be fully read" }).waitFor()
	assert.equal(
		await page.evaluate(() => sessionStorage.getItem("clara-ui-memory-settings:user-1")),
		"damaged saved recall draft",
	)
	await enabled.check()
	await limit.fill("3")
	await save.click()
	await sheet.getByText("Memory settings saved.", { exact: true }).waitFor()
	assert.equal(
		await page.evaluate(() => sessionStorage.getItem("clara-ui-memory-settings:user-1")),
		"damaged saved recall draft",
	)
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
	}
	await page.screenshot({ path: "/tmp/clara-native-songya-settings.png" })
	await sheet.getByRole("button", { name: "Close memory settings", exact: true }).click()
	await page.evaluate(() => sessionStorage.removeItem("clara-ui-memory-settings:user-1"))
	// Storage can accept writes while an earlier draft is temporarily unreadable.
	const unreadRecallDraft = JSON.stringify({
		draft: { memoryContextUserLimit: 8 },
		baseline: { memoryContextUserLimit: 3 },
	})
	await page.evaluate((raw) => {
		Storage.prototype.setItem = window.memoryStorageSetItem
		sessionStorage.setItem("clara-ui-memory-settings:user-1", raw)
		window.memoryStorageGet = Storage.prototype.getItem
		Storage.prototype.getItem = function (key) {
			if (key === "clara-ui-memory-settings:user-1") throw Error("Read unavailable")
			return window.memoryStorageGet.call(this, key)
		}
	}, unreadRecallDraft)
	await open()
	await sheet.getByRole("alert").filter({ hasText: "Saved settings draft could not be fully read" }).waitFor()
	await limit.fill("6")
	await page.evaluate(() => {
		Storage.prototype.getItem = window.memoryStorageGet
	})
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-memory-settings:user-1")), unreadRecallDraft)
	await limit.fill("7")
	await page.waitForFunction(
		() => JSON.parse(sessionStorage.getItem("clara-ui-memory-settings:user-1")).draft.memoryContextUserLimit === 7,
	)
	assert.equal(
		await page.evaluate(
			(raw) =>
				Object.keys(sessionStorage).some(
					(key) =>
						key.startsWith("clara-ui-memory-settings:user-1:recovery:") && sessionStorage.getItem(key) === raw,
				),
			unreadRecallDraft,
		),
		true,
	)
	await sheet.getByRole("button", { name: "Close memory settings", exact: true }).click()
	await open()
	assert.equal(await limit.inputValue(), "7")
	await save.click()
	await sheet.getByText("Memory settings saved.", { exact: true }).waitFor()
	await sheet.getByRole("button", { name: "Close memory settings", exact: true }).click()
	await page.evaluate(() => sessionStorage.removeItem("clara-ui-memory-settings:user-1"))
	// Equivalent journal scalars restore without discarding the pending recall edit.
	await page.evaluate(() =>
		sessionStorage.setItem(
			"clara-ui-memory-settings:user-1",
			JSON.stringify({
				draft: { memoryContextEnabled: "false", memoryContextUserLimit: "5" },
				baseline: { memoryContextEnabled: true, memoryContextUserLimit: 3 },
			}),
		),
	)
	failSource = true
	await open()
	await sheet.getByRole("alert").filter({ hasText: "Settings temporarily unavailable" }).waitFor()
	failSource = false
	await sheet.getByRole("button", { name: "Retry memory settings", exact: true }).click()
	await limit.waitFor()
	assert.equal(await limit.inputValue(), "5")
	assert.equal(await enabled.isChecked(), false)
	await sheet.getByRole("button", { name: "Close memory settings", exact: true }).click()
	// Superseded settings survive as an explicit recovery record; no legacy writes are attempted.
	await page.evaluate(() => {
		const raw = JSON.parse(sessionStorage.getItem("clara-ui-memory-settings:user-1"))
		raw.draft.memoryScope = "former-scope"
		raw.baseline.memoryScope = "older-scope"
		sessionStorage.setItem("clara-ui-memory-settings:user-1", JSON.stringify(raw))
	})
	await open()
	await sheet.getByRole("status").filter({ hasText: "Earlier memory settings are retained" }).waitFor()
	assert.equal(
		await page.evaluate(() =>
			Object.keys(sessionStorage).some(
				(key) =>
					key.startsWith("clara-ui-memory-settings:user-1:legacy:") &&
					sessionStorage.getItem(key).includes("former-scope"),
			),
		),
		true,
	)
	assert.equal(await limit.inputValue(), "5")
	await sheet.getByRole("button", { name: "Close memory settings", exact: true }).click()
	// A late configuration from the old account cannot survive the global transition.
	const held = {}
	holdConfig = held
	const captured = new Promise((resolve) => {
		held.captured = resolve
	})
	await open()
	await captured
	const oldDocument = await page.evaluate(() => window.memoryDocument)
	profile = "user-2"
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction((old) => window.memoryDocument !== old, oldDocument)
	held.release()
	await section.waitFor()
	assert.equal(await sheet.isVisible(), false)
	assert.equal(await page.getByText("/fixture/memory", { exact: true }).count(), 0)
	assert.ok(memoryReads.length > 0)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: Songya external administration/handoff, current recall fields and configuration, canonical interrupted-save recovery, damaged draft retention, profile isolation and phone/desktop layouts.",
	)
} finally {
	await fixture.close()
}
