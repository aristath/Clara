/* global document,window,innerWidth */
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
const require = createRequire(resolve(import.meta.dirname, "../../clara-web/package.json")),
	{ PNG } = require("pngjs"),
	QRCode = require("qrcode")
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = []
	let profile = "user-1",
		failAuth = true,
		enabled = true,
		qrCount = 0,
		failStatus = false,
		failQr = false,
		holdStatus = null,
		holdQr = null,
		failDevices = false,
		loseWrite = false,
		failWrite = false,
		loseAndRead = false,
		switchOnWrite = false,
		switchAfterWrite = false
	const payload = () =>
		"clara://pair?url=https%3A%2F%2Ffixture.invalid&token=fixture-" + profile + "-" + qrCount + "&exp=1234567890"
	const devices = {
		"user-1": [
			{ id: 1, label: "John phone", user: "user-1", createdAt: 1, lastSeen: 1, revoked: false },
			{ id: 2, label: "John tablet", user: "user-1", createdAt: 2, lastSeen: null, revoked: false },
			{ id: 3, label: "Old phone", user: "user-1", createdAt: 3, lastSeen: 1, revoked: true },
		],
		"user-2": [{ id: 4, label: "Mary phone", user: "user-2", createdAt: 4, lastSeen: null, revoked: false }],
	}
	await page.addInitScript(() => {
		let state = "disabled"
		window.ClaraNotifications = {
			status: () => state,
			enable: () => {
				state = "enabled"
				window.dispatchEvent(new Event("clara-notifications-changed"))
			},
			disable: () => {
				state = "disabled"
				window.dispatchEvent(new Event("clara-notifications-changed"))
			},
		}
	})
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.stack)
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => socket.close())
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return failAuth
				? json({ message: "Authentication unavailable" }, 503)
				: json({
						authenticated: !!profile,
						activeUserId: profile,
						users: profile ? [{ id: profile, label: profile }] : [],
					})
		if (!path.startsWith("/api/mobile")) return json([])
		if (method !== "GET" && switchOnWrite) {
			profile = "user-2"
			switchOnWrite = false
		}
		if (!profile) return json({ message: "Sign in" }, 401)
		if (request.headers()["x-clara-expected-user"] && request.headers()["x-clara-expected-user"] !== profile)
			return json({ message: "Profile changed. Refresh Connect before continuing." }, 409)
		if (path === "/api/mobile/status") {
			const status = { enabled, host: enabled ? "fixture.invalid" : null, port: enabled ? 443 : null }
			if (holdStatus) {
				const hold = holdStatus
				holdStatus = null
				await new Promise((resolve) => {
					hold.release = resolve
				})
			}
			return failStatus ? json({ message: "Remote status unavailable" }, 503) : json(status)
		}
		if (path === "/api/mobile/qr") {
			if (failQr) return json({ message: "Pairing code unavailable" }, 503)
			qrCount++
			const value = payload()
			if (holdQr) {
				const hold = holdQr
				holdQr = null
				await new Promise((resolve) => {
					hold.release = resolve
				})
			}
			return json({ payload: value })
		}
		if (method === "GET")
			return failDevices ? json({ message: "Devices unavailable" }, 503) : json({ devices: devices[profile] })
		writes.push({ path, profile })
		if (failWrite) return json({ message: "Revocation unavailable" }, 503)
		if (path === "/api/mobile/devices") for (const device of devices[profile]) device.revoked = true
		else {
			const id = Number(path.split("/").at(-2)),
				device = devices[profile].find((item) => item.id === id)
			if (!device) return json({ message: "Device not found" }, 404)
			device.revoked = true
		}
		if (switchAfterWrite) {
			profile = "user-2"
			switchAfterWrite = false
		}
		if (loseAndRead) failDevices = true
		return loseWrite || loseAndRead
			? json({ message: "Revocation reply interrupted" }, 503)
			: json({ ok: true, revoked: 2 })
	})
	const url = `http://127.0.0.1:${port}/connect`
	await page.goto(url)
	await page.getByRole("alert").filter({ hasText: "Authentication unavailable" }).waitFor()
	assert.equal(await page.getByText("Sign in to connect devices.", { exact: true }).isVisible(), false)
	failAuth = false
	await page.getByRole("button", { name: "Retry authentication", exact: true }).click()
	const main = page.locator(".connect-page"),
		image = page.getByRole("img", { name: "Pairing QR code", exact: true }),
		option = async (action) => {
			await page.getByRole("button", { name: "Connect options", exact: true }).click()
			await page
				.getByRole("dialog", { name: "Connect options", exact: true })
				.getByRole("button", { name: action, exact: true })
				.click()
		}
	await image.waitFor()
	await page.getByRole("button", { name: "Connect options", exact: true }).click()
	await page.keyboard.press("Escape")
	assert.equal(
		await page
			.getByRole("button", { name: "Connect options", exact: true })
			.evaluate((button) => button === document.activeElement),
		true,
	)
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	assert.equal(await page.getByRole("link", { name: "Connect", exact: true }).getAttribute("aria-current"), "page")
	await page.keyboard.press("Escape")
	const href = await page.getByRole("link", { name: "Open Clara on this phone", exact: true }).getAttribute("href")
	assert.equal(href, payload())
	// Inspect the served PNG: its module-center pixels must encode this exact payload and white quiet zone.
	const png = PNG.sync.read(Buffer.from((await image.getAttribute("src")).split(",")[1], "base64")),
		matrix = QRCode.create(href).modules,
		scale = png.width / (matrix.size + 4)
	for (let row = 0; row < matrix.size; row++)
		for (let col = 0; col < matrix.size; col++) {
			const x = Math.floor((col + 2.5) * scale),
				y = Math.floor((row + 2.5) * scale)
			assert.equal(png.data[(y * png.width + x) * 4], matrix.get(row, col) ? 0 : 255)
		}
	assert.equal(png.data[0], 255)
	await main.getByRole("heading", { name: "Paired devices (3)", exact: true }).waitFor()
	assert.equal(await page.getByRole("button", { name: "Revoke Old phone", exact: true }).isDisabled(), true)
	await page.getByRole("button", { name: "Enable notifications", exact: true }).click()
	await page.getByRole("button", { name: "Disable notifications", exact: true }).click()
	const before = qrCount
	await option("Refresh pairing code")
	await image.waitFor()
	assert.ok(qrCount > before)
	failQr = true
	await option("Refresh pairing code")
	await main.getByRole("alert").filter({ hasText: "Pairing code unavailable" }).waitFor()
	assert.equal(await image.isVisible(), false)
	assert.equal(await page.getByRole("link", { name: "Open Clara on this phone", exact: true }).isVisible(), false)
	failQr = false
	await page.getByRole("button", { name: "Retry pairing code", exact: true }).click()
	await image.waitFor()
	const staleQr = (holdQr = {})
	await option("Refresh pairing code")
	while (!staleQr.release) await new Promise((resolve) => setTimeout(resolve, 10))
	await option("Refresh Connect")
	await image.waitFor()
	const freshHref = await page
		.getByRole("link", { name: "Open Clara on this phone", exact: true })
		.getAttribute("href")
	const oldQrResponse = page.waitForResponse((response) => response.url().endsWith("/api/mobile/qr"))
	staleQr.release()
	await oldQrResponse
	assert.equal(
		await page.getByRole("link", { name: "Open Clara on this phone", exact: true }).getAttribute("href"),
		freshHref,
	)
	page.once("dialog", (dialog) => dialog.dismiss())
	await page.getByRole("button", { name: "Revoke John phone", exact: true }).click()
	assert.equal(writes.length, 0)
	page.once("dialog", (dialog) => dialog.accept())
	loseWrite = true
	await page.getByRole("button", { name: "Revoke John phone", exact: true }).click()
	await page.getByRole("button", { name: "Revoke John phone", exact: true }).waitFor({ state: "visible" })
	await page.waitForFunction(
		() =>
			document.querySelector(".connect-page")._x_dataStack[0].pending === null &&
			!document.querySelector(".connect-page")._x_dataStack[0].busy,
	)
	assert.equal(devices["user-1"][0].revoked, true)
	assert.equal(await page.getByRole("button", { name: "Revoke John phone", exact: true }).isDisabled(), true)
	loseWrite = false
	loseAndRead = true
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Revoke John tablet", exact: true }).click()
	await main
		.getByRole("alert")
		.filter({ hasText: /Revocation was not confirmed/ })
		.waitFor()
	const beforeReload = writes.length
	await page.reload()
	await main
		.getByRole("alert")
		.filter({ hasText: /Devices unavailable/ })
		.waitFor()
	assert.equal(writes.length, beforeReload)
	loseAndRead = false
	failDevices = false
	await page.getByRole("button", { name: "Retry paired devices", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".connect-page")._x_dataStack[0].pending === null)
	assert.equal(writes.length, beforeReload)
	devices["user-1"].push({ id: 5, label: "New phone", user: "user-1", createdAt: 5, lastSeen: null, revoked: false })
	await option("Refresh Connect")
	await main.getByRole("heading", { name: "Paired devices (4)", exact: true }).waitFor()
	page.once("dialog", (dialog) => dialog.accept())
	await option("Revoke all paired devices")
	await page.waitForFunction(() => !document.querySelector(".connect-page")._x_dataStack[0].busy)
	assert.ok(devices["user-1"].every((item) => item.revoked))
	assert.equal(devices["user-2"][0].revoked, false)
	failStatus = true
	failDevices = true
	await option("Refresh Connect")
	await main
		.getByRole("alert")
		.filter({ hasText: /Devices unavailable/ })
		.waitFor()
	assert.equal(await page.locator(".connect-device").count(), 4)
	failStatus = failDevices = false
	const staleStatus = (holdStatus = {})
	enabled = true
	await option("Refresh Connect")
	while (!staleStatus.release) await new Promise((resolve) => setTimeout(resolve, 10))
	enabled = false
	await option("Refresh Connect")
	await page.getByRole("heading", { name: "Remote web access is not running", exact: true }).waitFor()
	const oldStatusResponse = page.waitForResponse((response) => response.url().endsWith("/api/mobile/status"))
	staleStatus.release()
	await oldStatusResponse
	await page.waitForFunction(() => !document.querySelector(".connect-page")._x_dataStack[0].statusLoading)
	assert.equal(await image.isVisible(), false)
	const disabledCount = qrCount
	await option("Refresh Connect")
	assert.equal(qrCount, disabledCount)
	assert.equal(await image.isVisible(), false)
	enabled = true
	await option("Refresh Connect")
	await image.waitFor()
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		await page.evaluate(
			() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
		)
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
	}
	await page.evaluate(() => window.scrollTo(0, 0))
	await page.screenshot({ path: "/tmp/clara-native-connect-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-connect-phone.png" })
	devices["user-1"].push({ id: 6, label: "Fresh phone", user: "user-1", createdAt: 6, lastSeen: null, revoked: false })
	await option("Refresh Connect")
	await page.getByRole("button", { name: "Revoke Fresh phone", exact: true }).waitFor()
	const beforeSwitch = writes.length
	switchOnWrite = true
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Revoke Fresh phone", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".connect-page")?._x_dataStack?.[0]?.profile === "user-2")
	await page.getByRole("button", { name: "Revoke Mary phone", exact: true }).waitFor()
	assert.equal(writes.length, beforeSwitch)
	assert.equal(devices["user-1"].find((item) => item.id === 6).revoked, false)
	await image.waitFor()
	assert.ok(
		(await page.getByRole("link", { name: "Open Clara on this phone", exact: true }).getAttribute("href")).includes(
			"fixture-user-2-",
		),
	)
	profile = "user-1"
	await page.reload()
	await page.getByRole("button", { name: "Revoke Fresh phone", exact: true }).waitFor()
	switchAfterWrite = true
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Revoke Fresh phone", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".connect-page")?._x_dataStack?.[0]?.profile === "user-2")
	await page.getByRole("button", { name: "Revoke Mary phone", exact: true }).waitFor()
	assert.equal(devices["user-1"].find((item) => item.id === 6).revoked, true)
	assert.equal(devices["user-2"][0].revoked, false)
	const afterAcceptedSwitch = writes.length
	profile = "user-1"
	await page.reload()
	await image.waitFor()
	await page.waitForFunction(() => !document.querySelector(".connect-page")._x_dataStack[0].pending)
	assert.equal(writes.length, afterAcceptedSwitch)
	devices["user-1"].push({ id: 7, label: "Retry phone", user: "user-1", createdAt: 7, lastSeen: null, revoked: false })
	await option("Refresh Connect")
	await page.getByRole("button", { name: "Revoke Retry phone", exact: true }).waitFor()
	failWrite = true
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Revoke Retry phone", exact: true }).click()
	await main
		.getByRole("alert")
		.filter({ hasText: /Revocation was not confirmed/ })
		.waitFor()
	failWrite = false
	devices["user-1"].push({ id: 8, label: "Another phone", user: "user-1", createdAt: 8, lastSeen: null, revoked: false })
	await option("Refresh Connect")
	await page.getByRole("button", { name: "Revoke Another phone", exact: true }).waitFor()
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Revoke Another phone", exact: true }).click()
	await page.waitForFunction(() => !document.querySelector(".connect-page")._x_dataStack[0].busy)
	assert.deepEqual(
		await page.evaluate(() => document.querySelector(".connect-page")._x_dataStack[0].pending.ids),
		[7, 8],
	)
	devices["user-1"].push({ id: 9, label: "Later phone", user: "user-1", createdAt: 9, lastSeen: null, revoked: false })
	const beforeRetry = writes.length
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Retry revocation", exact: true }).click()
	await page.waitForFunction(
		() =>
			!document.querySelector(".connect-page")._x_dataStack[0].busy &&
			!document.querySelector(".connect-page")._x_dataStack[0].pending,
	)
	assert.equal(writes.length, beforeRetry + 1)
	assert.equal(writes.at(-1).path, "/api/mobile/devices/7/revoke")
	assert.equal(devices["user-1"].find((item) => item.id === 9).revoked, false)
	const damaged = '{"ids":["broken"]}'
	await page.evaluate((value) => sessionStorage.setItem("clara-ui-connect-revocation:user-1", value), damaged)
	await page.addInitScript(() => {
		window.connectStorage = Storage.prototype.setItem
		Storage.prototype.setItem = function (key, value) {
			if (key.includes(":recovery:")) throw Error("Quota")
			return window.connectStorage.call(this, key, value)
		}
	})
	await page.reload()
	await image.waitFor()
	await main
		.getByRole("alert")
		.filter({ hasText: /Saved revocation progress could not be read/ })
		.waitFor()
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Revoke Later phone", exact: true }).click()
	await page.waitForFunction(() => !document.querySelector(".connect-page")._x_dataStack[0].busy)
	assert.equal(devices["user-1"].find((item) => item.id === 9).revoked, true)
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-connect-revocation:user-1")), damaged)
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main.getByText("Sign in to connect devices.", { exact: true }).waitFor()
	assert.equal(await page.locator(".connect-device").count(), 0)
	profile = "user-1"
	await page.evaluate(() => window.dispatchEvent(new Event("clara-authenticated")))
	await image.waitFor()
	devices["user-1"] = []
	await option("Refresh Connect")
	await main.getByText("No devices paired yet.", { exact: true }).waitFor()
	assert.equal(await page.locator(".connect-device").count(), 0)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: native Connect QR pixels/link, notifications, owned device revocation/recovery without replay, unavailable/disabled states and responsive layouts.",
	)
} finally {
	await fixture.close()
}
