/* global document, innerWidth */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = []
	page.on("pageerror", (e) => errors.push(e.message))
	let profile = "user-1",
		healthy = true,
		model = "fixture-model",
		fail = false,
		hold = false,
		release,
		healthReads = 0
	await page.clock.install()
	await page.routeWebSocket("**/api/live/ws", (s) => s.close())
	await page.route("**/api/**", async (route) => {
		const path = new URL(route.request().url()).pathname
		assert.equal(route.request().method(), "GET", "Overview never writes user data")
		if (path === "/api/auth/status")
			return route.fulfill({ json: { authenticated: !!profile, activeUserId: profile, users: [] } })
		if (path === "/api/settings") return route.fulfill({ json: { defaultModel: model } })
		if (path === "/api/users")
			return route.fulfill({
				json: {
					activeUserId: profile,
					users: profile === "user-1" ? [{ id: "user-1" }] : [{ id: "user-1" }, { id: "user-2" }],
				},
			})
		if (path === "/api/health") {
			healthReads++
			const payload = { llm: { ok: healthy } }
			if (hold) {
				hold = false
				await new Promise((r) => (release = r))
			}
			return route.fulfill(fail ? { status: 503, json: { message: "Health unavailable" } } : { json: payload })
		}
		return route.fulfill({ json: [] })
	})
	for (let i = 0; i < 50; i++) {
		try {
			await fetch("http://127.0.0.1:" + port + "/overview")
			break
		} catch {
			await new Promise((r) => setTimeout(r, 50))
		}
	}
	hold = true
	await page.goto("http://127.0.0.1:" + port + "/overview")
	await page.getByText("Reading Clara runtime…", { exact: true }).waitFor()
	for (let i = 0; !release && i < 1000; i++) await new Promise((r) => setTimeout(r, 5))
	assert.equal(typeof release, "function", "health request reached the fixture")
	release()
	await page.getByText("api connected", { exact: true }).waitFor()
	assert.equal(
		await page
			.locator(".metric-value")
			.allTextContents()
			.then((v) => JSON.stringify(v)),
		JSON.stringify(["Healthy", "user-1"]),
	)
	await page.getByText("1 profile", { exact: true }).waitFor()
	await page.getByText("fixture-model", { exact: true }).waitFor()
	healthy = false
	model = ""
	await page.clock.runFor(15001)
	await page.getByText("Offline", { exact: true }).waitFor()
	await page.getByText("no model selected", { exact: true }).waitFor()
	fail = true
	await page.clock.runFor(15001)
	await page.getByRole("alert").filter({ hasText: "Health unavailable" }).waitFor()
	assert.equal(await page.getByText("Offline", { exact: true }).isVisible(), true)
	fail = false
	healthy = true
	await page.getByRole("button", { name: "Retry", exact: true }).click()
	await page.getByText("Healthy", { exact: true }).waitFor()
	hold = true
	release = null
	await page.clock.runFor(15001)
	for (let i = 0; !release && i < 1000; i++) await new Promise((r) => setTimeout(r, 5))
	assert.equal(typeof release, "function", "health request reached the fixture")
	profile = "user-2"
	release()
	await page.getByText("Profile changed. Retry to refresh Overview.", { exact: true }).waitFor()
	assert.equal(await page.getByText("user-1", { exact: true }).isVisible(), false)
	await page.getByRole("button", { name: "Retry", exact: true }).click()
	await page.getByText("user-2", { exact: true }).waitFor()
	await page.getByText("2 profiles", { exact: true }).waitFor()
	await page.screenshot({ path: "/tmp/clara-native-overview-phone.png" })
	for (const width of [320, 1280]) {
		await page.setViewportSize({ width, height: 900 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
	}
	profile = null
	await page.clock.runFor(15001)
	await page.getByRole("button", { name: "Sign in", exact: true }).waitFor()
	assert.equal(await page.getByText("user-2", { exact: true }).isVisible(), false)
	await page.getByRole("button", { name: "Sign in", exact: true }).click()
	await page.locator('.app-navigation a[href="/overview"]').waitFor()
	assert.equal(await page.locator('.app-navigation a[href="/overview"]').getAttribute("aria-current"), "page")
	assert.ok(healthReads >= 5)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: predecessor health/model/user/count, loading, polling, offline/fallback, failed-read retention/retry, profile-race isolation/sign-out, native navigation and phone/desktop overflow; zero user writes.",
	)
} finally {
	await fixture.close()
}
