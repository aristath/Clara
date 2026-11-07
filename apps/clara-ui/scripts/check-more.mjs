/* global document,window,innerWidth,getComputedStyle */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		terminals = []
	let profile = "user-1",
		authUnavailable = false
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.stack)
	})
	await page.addInitScript(() => {
		window.nativeShellMarker = crypto.randomUUID()
		window.lastNativeNavigation = ""
		window.addEventListener("clara-navigated", (event) => {
			window.lastNativeNavigation = new URL(event.detail.url).pathname
		})
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => socket.close())
	await page.routeWebSocket("**/api/terminal/ws?**", (socket) => {
		const terminal = { socket, messages: [], closed: false }
		terminals.push(terminal)
		socket.onMessage((message) => terminal.messages.push(JSON.parse(String(message))))
		socket.onClose(() => {
			terminal.closed = true
			void socket.close()
		})
		socket.send(JSON.stringify({ type: "output", data: "Fixture shell 🐶\r\n" }))
	})
	await page.route("**/api/**", async (route) => {
		const path = new URL(route.request().url()).pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status" && authUnavailable) return json({ message: "Profile check interrupted" }, 503)
		if (path === "/api/auth/status")
			return json({
				authenticated: !!profile,
				activeUserId: profile,
				users: profile ? [{ id: profile, label: "Fixture profile" }] : [],
			})
		if (path === "/api/bootstrap")
			return json({
				activeUserId: profile,
				users: [{ id: profile, label: "Fixture profile" }],
				settings: { defaultModel: "Fixture model" },
				health: { llm: { ok: true } },
			})
		if (path === "/api/sessions") return json([])
		if (path === "/api/mobile/status") return json({ enabled: false, host: null, port: null })
		if (path === "/api/mobile/devices") return json({ devices: [] })
		return json({ message: "Isolated shell fixture" }, 503)
	})
	const base = `http://127.0.0.1:${port}`
	await page.goto(base + "/more")
	const marker = await page.evaluate(() => window.nativeShellMarker),
		more = () => page.getByRole("navigation", { name: "More destinations", exact: true }),
		menu = async () => {
			await page.getByRole("button", { name: "Open menu", exact: true }).click()
		},
		waitFor = async (condition) => {
			const until = Date.now() + 10000
			while (!condition()) {
				assert.ok(Date.now() < until, "Fixture condition timed out")
				await new Promise((resolve) => setTimeout(resolve, 10))
			}
		}
	await page.getByRole("heading", { name: "More", exact: true }).waitFor()
	await more().getByRole("link", { name: "Overview", exact: true }).waitFor()
	assert.equal(await more().getByRole("link").count(), 11)
	assert.equal(await more().getByRole("link", { name: "Runs", exact: true }).count(), 0)
	for (const link of await more().getByRole("link").all()) {
		assert.equal(await link.locator('svg[aria-hidden="true"] path').count(), 1)
		assert.ok(await link.locator("path").getAttribute("d"))
	}
	const memories = more().getByRole("link", { name: "Memories", exact: true })
	assert.equal(await memories.getAttribute("href"), "http://127.0.0.1:8664/")
	assert.equal(await memories.getAttribute("target"), "_blank")
	assert.equal(await memories.getAttribute("rel"), "noopener noreferrer")
	await menu()
	const navigation = page.getByRole("navigation", { name: "Clara", exact: true })
	await navigation.getByRole("link", { name: "More", exact: true }).waitFor()
	assert.deepEqual(
		(await navigation.locator(".app-navigation a").allTextContents()).map((text) => text.trim()),
		["Chat", "Calendar", "Todos", "More"],
	)
	assert.equal(await navigation.getByRole("link", { name: "More", exact: true }).getAttribute("aria-current"), "page")
	const footer = navigation.getByRole("group", { name: "Sidebar controls", exact: true })
	for (const viewport of [
		{ width: 320, height: 400 },
		{ width: 390, height: 844 },
		{ width: 1280, height: 900 },
	]) {
		await page.setViewportSize(viewport)
		await navigation.locator(".chat-menu-content").evaluate((content) => {
			const spacer = document.createElement("div")
			spacer.dataset.footerProbe = "true"
			spacer.style.height = "1500px"
			content.append(spacer)
		})
		const before = await footer.boundingBox(),
			dialog = await page.getByRole("dialog", { name: "Navigation", exact: true }).boundingBox(),
			content = await navigation.locator(".chat-menu-content").boundingBox()
		assert.ok(Math.abs(before.y + before.height - dialog.y - dialog.height) < 1, "controls stay at the menu bottom")
		assert.ok(content.y + content.height <= before.y + 1, "scrolling content cannot cover the controls")
		for (const button of await footer.getByRole("button").all()) {
			assert.equal((await button.innerText()).trim(), "", "controls show icons instead of text")
			assert.equal(await button.locator("svg").count(), 1)
			const box = await button.boundingBox()
			assert.ok(box.width >= 44 && box.height >= 44)
		}
		await navigation.locator(".chat-menu-content").evaluate((content) => {
			content.scrollTop = content.scrollHeight
		})
		assert.deepEqual(await footer.boundingBox(), before, "scrolling long chat lists never moves the controls")
		await navigation.locator("[data-footer-probe]").evaluate((spacer) => spacer.remove())
	}
	await page.setViewportSize({ width: 390, height: 844 })
	for (let index = 0; index < 8; index++) {
		await page.keyboard.press("Tab")
		assert.equal(await page.evaluate(() => !!document.activeElement.closest(".chat-menu-dialog")), true)
	}
	await page.keyboard.press("Escape")
	await page.waitForFunction(() => document.activeElement?.matches('button[aria-label="Open menu"]'))
	assert.equal(
		await page
			.getByRole("button", { name: "Open menu", exact: true })
			.evaluate((element) => element === document.activeElement),
		true,
	)
	await menu()
	await page.mouse.click(380, 800)
	await page.getByRole("button", { name: "Open menu", exact: true }).waitFor()
	await menu()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	const terminal = page.getByRole("region", { name: "Terminal", exact: true })
	await terminal
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	await waitFor(() => terminals.length === 1 && terminals[0].messages.some((message) => message.type === "ack"))
	assert.equal(new URL(terminals[0].socket.url()).searchParams.get("expectedUser"), profile)
	assert.equal(
		terminals[0].messages.find((message) => message.type === "ack").bytes,
		Buffer.byteLength("Fixture shell 🐶\r\n"),
	)
	const beforeMain = await page.locator("#clara-page").boundingBox(),
		beforeTerminal = await terminal.boundingBox(),
		divider = page.getByRole("separator", { name: "Resize terminal", exact: true })
	await divider.focus()
	await page.keyboard.press("ArrowUp")
	assert.equal(await divider.getAttribute("aria-valuenow"), "55")
	assert.ok((await page.locator("#clara-page").boundingBox()).height < beforeMain.height)
	assert.ok((await terminal.boundingBox()).height > beforeTerminal.height)
	const dividerBounds = await divider.boundingBox()
	await page.mouse.move(dividerBounds.x + dividerBounds.width / 2, dividerBounds.y + 4)
	await page.mouse.down()
	await page.mouse.move(dividerBounds.x + dividerBounds.width / 2, 1)
	await page.mouse.up()
	assert.equal(await divider.getAttribute("aria-valuenow"), "80")
	await divider.focus()
	for (let index = 0; index < 6; index++) await page.keyboard.press("ArrowDown")
	assert.equal(await divider.getAttribute("aria-valuenow"), "50")
	await page.screenshot({ path: "/tmp/clara-native-more-dark-phone.png" })
	await menu()
	await page.getByRole("button", { name: "Light mode", exact: true }).click()
	assert.equal(await page.locator("html").getAttribute("data-clara-theme"), "light")
	assert.equal(
		await page.locator("html").evaluate((element) => getComputedStyle(element).backgroundColor),
		"rgb(255, 255, 255)",
	)
	assert.equal(
		await page.locator(".more-page").evaluate((element) => getComputedStyle(element).color),
		"rgb(24, 24, 24)",
	)
	assert.equal(terminals.length, 1)
	assert.equal(terminals[0].closed, false)
	await terminal.locator(".xterm-rows").getByText("Fixture shell 🐶", { exact: false }).waitFor()
	await page.screenshot({ path: "/tmp/clara-native-more-light-phone.png" })
	await terminal.locator(".xterm-helper-textarea").fill("fixture-input")
	await waitFor(() => terminals[0].messages.some((message) => message.type === "input"))
	await more().getByRole("link", { name: "Overview", exact: true }).click()
	await page.getByRole("heading", { name: "Overview", exact: true }).waitFor()
	assert.equal(await page.evaluate(() => window.nativeShellMarker), marker)
	await page.goBack()
	await page.getByRole("heading", { name: "More", exact: true }).waitFor()
	assert.equal(await page.evaluate(() => window.nativeShellMarker), marker)
	await more().getByRole("link", { name: "Overview", exact: true }).waitFor()
	await page.setViewportSize({ width: 2048, height: 900 })
	const destinations = await more()
		.getByRole("link")
		.evaluateAll((links) =>
			links
				.filter((link) => link.target !== "_blank")
				.map((link) => ({ label: link.textContent.trim(), path: new URL(link.href).pathname })),
		)
	for (const destination of destinations) {
		await page.evaluate(() => {
			window.lastNativeNavigation = ""
		})
		await more().getByRole("link", { name: destination.label, exact: true }).click()
		await page.waitForFunction((path) => window.lastNativeNavigation === path, destination.path)
		assert.ok(
			Math.abs(
				(await page.locator("main").boundingBox()).width -
					(await page.locator("#clara-page").boundingBox()).width,
			) < 1,
			destination.label + " fills the available width",
		)
		assert.equal(await page.evaluate(() => window.nativeShellMarker), marker)
		assert.equal(terminals.length, 1)
		assert.equal(terminals[0].closed, false)
		await menu()
		await navigation.getByRole("link", { name: "More", exact: true }).click()
		await page.getByRole("heading", { name: "More", exact: true }).waitFor({ state: "attached" })
	}
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth)
	}
	await page.setViewportSize({ width: 390, height: 844 })
	assert.equal(terminals.length, 1)
	assert.equal(terminals[0].closed, false)
	await terminal
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	await more().getByRole("link", { name: "Connect", exact: true }).click()
	await page.getByRole("heading", { name: "Connect", exact: true }).waitFor()
	await page.getByRole("heading", { name: "Remote web access is not running", exact: true }).waitFor()
	assert.equal(terminals.length, 1)
	await menu()
	await navigation.getByRole("link", { name: "More", exact: true }).click()
	await page.getByRole("heading", { name: "More", exact: true }).waitFor()
	await more().getByRole("link", { name: "Connect", exact: true }).click()
	await page.getByRole("heading", { name: "Remote web access is not running", exact: true }).waitFor()
	assert.equal(await page.evaluate(() => window.nativeShellMarker), marker)
	await terminal.getByRole("button", { name: "New terminal session", exact: true }).click()
	await terminal.getByRole("tab", { name: "Terminal 2", exact: true }).waitFor()
	await waitFor(() => terminals.length === 2)
	await terminal.getByRole("tab", { name: "Terminal 2", exact: true }).focus()
	await page.keyboard.press("Home")
	assert.equal(
		await terminal.getByRole("tab", { name: "Terminal 1", exact: true }).getAttribute("aria-selected"),
		"true",
	)
	await page.keyboard.press("End")
	assert.equal(
		await terminal.getByRole("tab", { name: "Terminal 2", exact: true }).getAttribute("aria-selected"),
		"true",
	)
	await terminal.getByRole("button", { name: "Hide terminal pane", exact: true }).click()
	await terminal.waitFor({ state: "hidden" })
	const hiddenAcks = terminals[1].messages.filter((message) => message.type === "ack").length
	terminals[1].socket.send(JSON.stringify({ type: "output", data: "Output while hidden\r\n" }))
	await waitFor(() => terminals[1].messages.filter((message) => message.type === "ack").length > hiddenAcks)
	assert.equal(
		terminals.some((item) => item.closed),
		false,
	)
	await menu()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await terminal.waitFor()
	assert.equal(terminals.length, 2)
	await terminal.locator(".xterm-rows").getByText("Output while hidden", { exact: false }).waitFor()
	await terminal.getByRole("button", { name: "Close Terminal 1", exact: true }).click()
	await waitFor(() => terminals[0].closed)
	assert.equal(terminals[1].closed, false)
	await terminal.getByRole("button", { name: "Close Terminal 2", exact: true }).click()
	await terminal.waitFor({ state: "hidden" })
	await waitFor(() => terminals[1].closed)
	// An unavailable auth read keeps the shell; recovery clears only the auth warning.
	await menu()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await waitFor(() => terminals.length === 3)
	authUnavailable = true
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page
		.getByLabel("Page status", { exact: true })
		.getByRole("alert")
		.filter({ hasText: "Profile check interrupted" })
		.waitFor()
	assert.equal(terminals[2].closed, false)
	authUnavailable = false
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page
		.getByLabel("Page status", { exact: true })
		.getByRole("alert")
		.filter({ hasText: "Profile check interrupted" })
		.waitFor({ state: "hidden" })
	assert.equal(terminals[2].closed, false)
	profile = "different-profile"
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction((old) => window.nativeShellMarker !== old, marker)
	await waitFor(() => terminals[2].closed)
	assert.equal(await page.locator("clara-terminal").count(), 0)
	assert.equal(terminals.length, 3, "A profile change must never reopen the old shell")
	assert.equal(await page.locator("html").getAttribute("data-clara-theme"), "light")
	assert.deepEqual(errors, [])
	console.log("PASS: native More, persistent page navigation, shared terminal wire/ACK/profile/session lifecycle.")
} finally {
	await fixture.close()
}
