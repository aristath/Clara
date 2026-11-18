/* global document, window, getComputedStyle */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture()
try {
	const page = await fixture.browser.newPage(),
		errors = []
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => errors.push(error.message))
	const image = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA0cAAAAASUVORK5CYII=",
		"base64",
	)
	await page.routeWebSocket("**/api/live/ws", (socket) => socket.close())
	await page.route("**/api/**", (route) => {
		const path = new URL(route.request().url()).pathname
		if (path === "/api/auth/status")
			return route.fulfill({ json: { authenticated: true, activeUserId: "fixture", users: [] } })
		if (path === "/api/bootstrap")
			return route.fulfill({ json: { activeUserId: "fixture", users: [], settings: {}, health: {} } })
		if (path === "/api/sessions") return route.fulfill({ json: [] })
		if (path === "/api/media")
			return route.fulfill({
				json: {
					items: Array.from({ length: 12 }, (_, i) => ({
						id: "example" + i,
						filename: "example-" + i + ".png",
						mimeType: "image/png",
						sizeBytes: 100,
						url: "/api/assets/example" + i,
						source: "upload",
						createdAt: 1700000000000,
						description: "Example",
						people: [],
						tags: [],
						canRegenerate: true,
						width: 200,
						height: 150,
					})),
					total: 12,
					sizeBytes: 1200,
				},
			})
		if (path.startsWith("/api/assets/")) return route.fulfill({ body: image, contentType: "image/png" })
		return route.fulfill({ status: 503, json: { message: "Isolated menu fixture" } })
	})
	const check = async (trigger, dialog) => {
		await dialog.waitFor({ state: "visible" })
		await page.waitForFunction(
			(el) => {
				const box = el.getBoundingClientRect()
				return (
					box.x >= 0 &&
					box.y >= 0 &&
					box.right <= window.innerWidth + 1 &&
					box.bottom <= window.innerHeight + 1
				)
			},
			await dialog.elementHandle(),
		)
		const a = await trigger.boundingBox(),
			b = await dialog.boundingBox(),
			viewport = page.viewportSize()
		assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= viewport.width + 1 && b.y + b.height <= viewport.height + 1)
		if (a.y >= 0 && a.y + a.height <= viewport.height)
			assert.ok(
				Math.min(Math.abs(b.y - a.y - a.height), Math.abs(b.y + b.height - a.y)) <= 5,
				"Menu opens above or below its trigger",
			)
		assert.ok(b.x <= a.x + a.width && b.x + b.width >= a.x, "Menu aligns with its trigger")
		assert.equal(
			await dialog.evaluate((el) => getComputedStyle(el, "::backdrop").backgroundColor),
			"rgba(0, 0, 0, 0)",
		)
	}
	const pages = [
		["/media", "Library options"],
		["/calendar", "Calendar options"],
		["/todos", "Todo options"],
		["/files", "File options"],
		["/playbooks", "Playbook options"],
		["/runs", "Run options"],
		["/skills", "Skill options"],
		["/settings/runtime", "Settings options"],
		["/connect", "Connect options"],
		["/diagnostics", "Diagnostics options"],
		["/desktop", "Desktop options"],
		["/chat", "Chat options"],
	]
	for (const viewport of [
		{ width: 320, height: 480 },
		{ width: 390, height: 844 },
		{ width: 2048, height: 1200 },
	]) {
		await page.setViewportSize(viewport)
		for (const [path, label] of pages) {
			await page.goto(`http://127.0.0.1:${fixture.port}${path}`)
			const trigger = page.getByRole("button", { name: label, exact: true }),
				dialog = page.locator("dialog.action-menu[open]")
			// Dispatch a click without focusing the button, as touch browsers may do.
			await trigger.dispatchEvent("click")
			await check(trigger, dialog)
			await page.keyboard.press("Escape")
			await dialog.waitFor({ state: "hidden" })
			await page.waitForFunction((el) => document.activeElement === el, await trigger.elementHandle())
			await trigger.click()
			await check(trigger, dialog)
			await page.mouse.click(1, viewport.height - 1)
			await dialog.waitFor({ state: "hidden" })
		}
		await page.goto(`http://127.0.0.1:${fixture.port}/media`)
		const trigger = page.getByRole("button", { name: "Actions for example-5.png", exact: true }),
			dialog = page.getByRole("dialog", { name: "Media actions", exact: true })
		await trigger.click()
		await check(trigger, dialog)
		const close = dialog.getByRole("button", { name: "Close library options", exact: true })
		assert.ok((await close.boundingBox()).width >= 44, "Long menu titles do not squeeze Close")
		await dialog.evaluate((el) => (el.scrollTop = el.scrollHeight))
		await page.waitForFunction(
			(el) => el.scrollTop > 0 || el.scrollHeight <= el.clientHeight,
			await dialog.elementHandle(),
		)
		await dialog.getByRole("button", { name: "Delete", exact: true }).scrollIntoViewIfNeeded()
		assert.ok(
			await dialog.getByRole("button", { name: "Delete", exact: true }).evaluate((el) => {
				const b = el.getBoundingClientRect()
				return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
			}),
		)
		await page.screenshot({ path: `/tmp/clara-anchored-media-menu-${viewport.width}.png` })
		await page.setViewportSize({ ...viewport, height: viewport.height - 100 })
		await check(trigger, dialog)
		await page.keyboard.press("Escape")
		await dialog.waitFor({ state: "hidden" })
		// Recovery can open an options menu without a preceding button click.
		await page.evaluate(async () => {
			const { default: Alpine } = await import("/vendor/alpine.min.js")
			Alpine.$data(document.querySelector(".media-library")).openOptions()
		})
		const libraryTrigger = page.getByRole("button", { name: "Library options", exact: true })
		await check(libraryTrigger, page.getByRole("dialog", { name: "Library options", exact: true }))
		await page.keyboard.press("Escape")
	}
	assert.deepEqual(errors, [])
	console.log(
		"PASS: all twelve action menus anchor to their triggers; mobile/desktop edges, touch clicks, resize, scroll, Escape/outside dismissal and focus restoration.",
	)
} finally {
	await fixture.close()
}
