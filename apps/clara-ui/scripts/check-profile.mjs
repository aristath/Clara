/* global document, innerWidth, window */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = []
	let user = "user-1",
		failRead = true,
		failWrite = false,
		loseWrite = false,
		holdWrite = false,
		release
	const profiles = {
		"user-1": { id: "user-1", label: "John", pinConfigured: false },
		"user-2": { id: "user-2", label: "Mary", pinConfigured: true },
	}
	page.on("pageerror", (e) => errors.push(e.message))
	await page.routeWebSocket("**/api/live/ws", (s) => s.close())
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			path = new URL(request.url()).pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({ authenticated: !!user, activeUserId: user, users: Object.values(profiles) })
		if (path === "/api/users/me") {
			if (request.method() === "GET")
				return failRead ? json({ message: "Profile unavailable" }, 503) : json(profiles[user])
			const input = request.postDataJSON()
			writes.push(input)
			if (input.expectedUserId !== user)
				return json({ message: "Profile changed. Reload the profile before saving." }, 409)
			if (failWrite) return json({ message: "Save unavailable" }, 503)
			profiles[user] = {
				...profiles[user],
				label: input.label,
				pinConfigured: !!input.pin || profiles[user].pinConfigured,
			}
			const saved = { ...profiles[user] }
			if (holdWrite) {
				holdWrite = false
				await new Promise((r) => (release = r))
			}
			return loseWrite ? json({ message: "Reply interrupted" }, 503) : json(saved)
		}
		if (path === "/api/auth/logout") {
			if (failWrite) return json({ message: "Logout unavailable" }, 503)
			user = null
			return json({ ok: true })
		}
		return json([])
	})
	await page.goto("http://127.0.0.1:" + port + "/profile")
	await page.getByText("Profile unavailable", { exact: true }).waitFor()
	failRead = false
	await page.getByRole("button", { name: "Retry profile", exact: true }).click()
	const label = page.getByRole("textbox", { name: "Display name", exact: true }),
		save = page.getByRole("button", { name: "Save", exact: true })
	await label.waitFor()
	assert.equal(await label.inputValue(), "John")
	assert.equal(await save.isDisabled(), true)
	await page.getByText("default PIN", { exact: true }).waitFor()
	// A transient read failure must not allow a later write to erase an unread name draft.
	await page.evaluate(async () => {
		sessionStorage.setItem("clara-ui-profile-label:user-1", "Earlier unsent name")
		window.profileStorageGet = Storage.prototype.getItem
		Storage.prototype.getItem = function (key) {
			if (key === "clara-ui-profile-label:user-1") throw Error("Read unavailable")
			return window.profileStorageGet.call(this, key)
		}
		await document.querySelector(".profile-page")._x_dataStack[0].load()
	})
	await page.getByText(/Saved name could not be read/).waitFor()
	await label.fill("Draft while storage is unavailable")
	await page.evaluate(() => {
		Storage.prototype.getItem = window.profileStorageGet
	})
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-profile-label:user-1")), "Earlier unsent name")
	await label.fill("Recovered local name")
	assert.equal(
		await page.evaluate(() =>
			Object.keys(sessionStorage).some(
				(key) =>
					key.startsWith("clara-ui-profile-label:user-1:recovery:") &&
					sessionStorage.getItem(key) === "Earlier unsent name",
			),
		),
		true,
	)
	await page.reload()
	await label.waitFor()
	assert.equal(await label.inputValue(), "Recovered local name")
	await label.fill("  New name  ")
	await page.reload()
	await label.waitFor()
	assert.equal(await label.inputValue(), "  New name  ")
	const pin = page.getByLabel("New PIN", { exact: true }),
		confirm = page.getByLabel("Confirm PIN", { exact: true })
	await pin.fill("1a2")
	assert.equal(await pin.inputValue(), "12")
	await pin.fill("1234")
	await confirm.fill("1233")
	assert.equal(await save.isDisabled(), true)
	await confirm.fill("1234")
	await page.getByRole("button", { name: "Show new PIN", exact: true }).click()
	assert.equal(await pin.getAttribute("type"), "text")
	failWrite = true
	await save.click()
	await page.getByText("Save unavailable", { exact: true }).waitFor()
	assert.equal(await pin.inputValue(), "1234")
	assert.equal(await page.evaluate(() => JSON.stringify(sessionStorage).includes("1234")), false)
	failWrite = false
	loseWrite = true
	await save.click()
	await page.getByText("Reply interrupted", { exact: true }).waitFor()
	assert.equal(profiles["user-1"].label, "New name")
	assert.equal(await pin.inputValue(), "1234")
	loseWrite = false
	await save.click()
	await page.getByText("Saved", { exact: true }).waitFor()
	assert.equal(await pin.inputValue(), "")
	assert.equal(await confirm.inputValue(), "")
	assert.equal(writes.at(-1).expectedUserId, "user-1")
	assert.equal(writes.at(-1).label, "New name")
	await page.getByText("PIN set", { exact: true }).waitFor()
	await label.fill("Remember me")
	await page.reload()
	await label.waitFor()
	assert.equal(await label.inputValue(), "Remember me")
	user = "user-2"
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction(() => document.querySelector('[aria-label="Display name"]')?.value === "Mary")
	assert.equal(await pin.inputValue(), "")
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-chat-menu")))
	await page.waitForFunction(() => document.querySelector(".chat-menu-profile-name").textContent === "Mary")
	await page.getByRole("button", { name: "Close menu", exact: true }).click()
	await label.fill("   ")
	assert.equal(await save.isDisabled(), true)
	await label.fill("Mary draft")
	holdWrite = true
	await save.click()
	for (let i = 0; !release && i < 1000; i++) await new Promise((r) => setTimeout(r, 5))
	assert.equal(typeof release, "function")
	user = "user-1"
	release()
	await page.waitForFunction(() => document.querySelector('[aria-label="Display name"]')?.value === "Remember me")
	assert.equal(await pin.inputValue(), "")
	await page.screenshot({ path: "/tmp/clara-native-profile-phone.png" })
	for (const width of [320, 1280]) {
		await page.setViewportSize({ width, height: 900 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
	}
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-chat-menu")))
	await page.getByRole("button", { name: "Logout", exact: true }).waitFor()
	failWrite = true
	await page.getByRole("button", { name: "Logout", exact: true }).click()
	await page.getByText("Logout unavailable", { exact: true }).waitFor()
	assert.equal(user, "user-1")
	failWrite = false
	await page.getByRole("button", { name: "Logout", exact: true }).click()
	await page.getByText("Sign in to edit your profile.", { exact: true }).waitFor()
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.activeSessionId")), null)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: profile loading/retry, name drafts/trim, PIN status/digits/confirmation/reveal, dirty state, failed and lost-reply saves, PIN memory-only handling, profile changes and stale save replies, logout success/failure and phone/desktop layout; isolated writes only.",
	)
} finally {
	await fixture.close()
}
