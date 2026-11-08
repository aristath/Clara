/* global window, document, getComputedStyle */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"

const fixture = await nativeFixture()
try {
	const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		sockets = [],
		writes = []
	let unread = true,
		failPage = false,
		failModule = true,
		createRelease,
		holdCreate = false,
		holdPage = false,
		pageRelease,
		authFailure = false,
		loseRename = true,
		deleted = false,
		holdSessions = false
	const sessionReleases = []
	const session = { id: "sidebar", name: "Sidebar chat", private: false, locked: false, archived_at: null }
	page.setDefaultTimeout(10000)
	const withDialog = async (action, task) => {
		const pending = page.waitForEvent("dialog"),
			work = task()
		const dialog = await pending
		await dialog[action]()
		await work
	}
	page.on("pageerror", (error) => errors.push(error.message))
	await page.addInitScript(() => {
		window.documentMarker = crypto.randomUUID()
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		sockets.push(socket)
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return authFailure
				? json({ message: "Authentication temporarily unavailable" }, 503)
				: json({ authenticated: true, activeUserId: "fixture", users: [] })
		if (path === "/api/sessions") {
			if (request.method() === "POST") {
				writes.push({ path, method: "POST" })
				if (holdCreate)
					await new Promise((resolve) => {
						createRelease = resolve
					})
				return json({ ...session, id: "created-sidebar", name: "Created sidebar chat" }, 201)
			}
			if (holdSessions) await new Promise((resolve) => sessionReleases.push(resolve))
			return json(
				!deleted && !!session.archived_at === url.searchParams.has("archived")
					? [{ ...session, name: session.locked ? "Private chat" : session.name, unread }]
					: [],
			)
		}
		if (path === "/api/sessions/sidebar/privacy") {
			session.private = request.method() === "POST"
			session.locked = session.private
			return json(session)
		}
		if (path === "/api/sessions/sidebar/unlock") {
			session.locked = request.method() === "DELETE"
			return json(session)
		}
		if (path === "/api/sessions/sidebar") {
			if (request.method() === "DELETE") {
				deleted = true
				return json({ ok: true })
			}
			if (deleted) return json({ message: "Gone" }, 404)
			if (request.method() === "PUT") {
				assert.equal(request.headers()["x-clara-expected-user"], "fixture")
				const patch = request.postDataJSON()
				writes.push(patch)
				if ("name" in patch) session.name = patch.name
				if ("archived" in patch) session.archived_at = patch.archived ? Date.now() : null
				if (patch.name && loseRename) {
					loseRename = false
					return json({ message: "Rename reply interrupted" }, 503)
				}
			}
			return json(session)
		}
		if (path === "/api/skills")
			return json([
				{
					id: "fixture-skill",
					name: "Fixture skill",
					description: "Fixture",
					content: "Instructions",
					source: "local",
					disabled: false,
				},
			])
		if (path === "/api/settings") return json({ defaultModel: "Fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { ok: true, models: ["Fixture"] } })
		if (path === "/api/bootstrap") return json({ activeUserId: "fixture", users: [], settings: {}, health: {} })
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		return json({ message: "Isolated route unavailable" }, 503)
	})
	await page.route("**/overview", async (route) => {
		if (failPage) return route.fulfill({ status: 503, body: "Fixture page unavailable" })
		if (holdPage)
			await new Promise((resolve) => {
				pageRelease = resolve
			})
		return route.continue()
	})
	await page.route("**/generated/desktop.min.js", (route) =>
		failModule ? route.fulfill({ status: 503, body: "Fixture module unavailable" }) : route.continue(),
	)
	const base = `http://127.0.0.1:${fixture.port}`,
		menu = () => page.getByRole("button", { name: "Open menu", exact: true }).click(),
		go = async (name) => {
			await menu()
			await page
				.getByRole("navigation", { name: "Clara", exact: true })
				.getByRole("link", { name, exact: true })
				.click()
		},
		more = () => page.getByRole("navigation", { name: "More destinations", exact: true }),
		wait = async (predicate) => {
			const until = Date.now() + 10000
			while (!predicate()) {
				assert.ok(Date.now() < until)
				await new Promise((resolve) => setTimeout(resolve, 10))
			}
		}
	await page.goto(base + "/more")
	await page.getByRole("heading", { name: "More", exact: true }).waitFor()
	const marker = await page.evaluate(() => window.documentMarker),
		status = page.getByRole("status", { name: "Live connection", exact: true })
	await status.waitFor()
	await wait(() => sockets.length === 1)
	sockets[0].send(JSON.stringify({ type: "hello", instance: "global-live" }))
	await status.waitFor({ state: "hidden" })
	await menu()
	const badge = page.locator('.chat-menu a[href="/chat?session=sidebar"] [aria-label="Unread replies"]')
	await badge.waitFor()
	unread = false
	sockets[0].send(
		JSON.stringify({
			type: "activity",
			id: "activity",
			seq: 1,
			event: { seq: 1, type: "chat.read-state.updated", event: { sessionId: "sidebar" } },
		}),
	)
	await badge.waitFor({ state: "hidden" })
	const sidebar = page.getByRole("navigation", { name: "Clara", exact: true }),
		refreshing = sidebar.getByRole("status", { name: "Refreshing chats", exact: true }),
		logout = sidebar.getByRole("button", { name: "Logout", exact: true }),
		stableTargets = [
			sidebar.getByRole("link", { name: "More", exact: true }),
			logout,
			sidebar.getByRole("link", { name: "Sidebar chat", exact: true }),
		]
	for (const viewport of [
		{ width: 320, height: 480 },
		{ width: 390, height: 844 },
		{ width: 1280, height: 900 },
	]) {
		await page.setViewportSize(viewport)
		await refreshing.waitFor({ state: "hidden" })
		const before = await Promise.all(stableTargets.map((target) => target.boundingBox()))
		holdSessions = true
		await page.evaluate(() => window.dispatchEvent(new Event("chat-sessions-changed")))
		await refreshing.waitFor()
		await wait(() => sessionReleases.length > 0)
		assert.deepEqual(
			await Promise.all(stableTargets.map((target) => target.boundingBox())),
			before,
			"Refreshing does not move click targets",
		)
		assert.ok(
			await logout.evaluate((button) => {
				const box = button.getBoundingClientRect()
				return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
			}),
		)
		holdSessions = false
		for (const release of sessionReleases.splice(0)) release()
		await refreshing.waitFor({ state: "hidden" })
		assert.deepEqual(await Promise.all(stableTargets.map((target) => target.boundingBox())), before)
	}
	for (const viewport of [
		{ width: 320, height: 400 },
		{ width: 390, height: 844 },
		{ width: 1280, height: 900 },
	]) {
		await page.setViewportSize(viewport)
		for (const theme of ["dark", "light"]) {
			await page.evaluate(async (theme) => {
				const { default: Alpine } = await import("/vendor/alpine.min.js")
				Alpine.store("shell").applyTheme(theme)
			}, theme)
			const trigger = page.getByLabel("Actions for Sidebar chat", { exact: true })
			await trigger.click()
			const popup = page.locator(".chat-session-options[open] > div")
			await popup.waitFor({ state: "visible" })
			const box = await popup.boundingBox()
			assert.ok(
				box.x >= 0 &&
					box.y >= 0 &&
					box.x + box.width <= viewport.width &&
					box.y + box.height <= viewport.height,
			)
			assert.deepEqual(
				(await popup.getByRole("button").allTextContents()).map((text) => text.trim()),
				["Rename", "Count context", "Archive", "Make private", "Delete chat"],
			)
			for (const button of await popup.getByRole("button").all()) {
				assert.equal(await button.locator("svg").count(), 1)
				assert.ok(
					await button.evaluate((button) => {
						const box = button.getBoundingClientRect(),
							style = getComputedStyle(button)
						return (
							box.height >= 44 &&
							style.borderTopWidth === "0px" &&
							button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
						)
					}),
				)
			}
			const color = await popup
				.getByRole("button", { name: "Delete chat", exact: true })
				.evaluate((button) => getComputedStyle(button).color)
			const [red, green, blue] = color.match(/\d+/g).map(Number)
			assert.ok(red > green && red > blue)
			if (viewport.width === 390) await page.screenshot({ path: `/tmp/clara-action-menu-${theme}.png` })
			await page.keyboard.press("Escape")
			await popup.waitFor({ state: "hidden" })
			assert.ok(await trigger.evaluate((element) => document.activeElement === element))
			assert.ok(await page.getByRole("dialog", { name: "Navigation", exact: true }).isVisible())
		}
	}
	await page.setViewportSize({ width: 390, height: 844 })
	await page.getByLabel("Actions for Sidebar chat", { exact: true }).click()
	await page.locator(".chat-session-options[open]").getByRole("button", { name: "Rename", exact: true }).click()
	const dialog = page.getByRole("dialog", { name: "Rename chat", exact: true })
	await dialog.getByRole("textbox", { name: "Chat name", exact: true }).fill("Renamed from More")
	await dialog.getByRole("button", { name: "Save name", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	assert.equal(session.name, "Renamed from More")
	assert.equal(
		writes.filter((write) => write.name === "Renamed from More").length,
		1,
		"Canonical recovery must not replay a saved rename",
	)
	assert.equal(new URL(page.url()).pathname, "/more")
	await page.getByLabel("Actions for Renamed from More", { exact: true }).click()
	await page.locator(".chat-session-options[open]").getByRole("button", { name: "Archive", exact: true }).click()
	await wait(() => !!session.archived_at)
	const archived = page.getByRole("region", { name: "Archived chats", exact: true }),
		archiveToggle = archived.getByRole("button", { name: "Archived chats", exact: true }),
		archivedChat = archived.getByRole("link", { name: "Renamed from More", exact: true })
	assert.equal(await archiveToggle.getAttribute("aria-expanded"), "false")
	assert.equal(await archivedChat.isVisible(), false)
	await archiveToggle.click()
	await page
		.getByRole("region", { name: "Archived chats", exact: true })
		.getByRole("link", { name: "Renamed from More", exact: true })
		.waitFor()
	assert.equal(await archiveToggle.getAttribute("aria-expanded"), "true")
	await archiveToggle.focus()
	await page.keyboard.press("Enter")
	await archivedChat.waitFor({ state: "hidden" })
	await page.keyboard.press("Space")
	await archivedChat.waitFor({ state: "visible" })
	await page.getByLabel("Actions for Renamed from More", { exact: true }).click()
	await page.locator(".chat-session-options[open]").getByRole("button", { name: "Make private", exact: true }).click()
	const privacy = page.getByRole("dialog", { name: "Make chat private", exact: true })
	await privacy.getByRole("textbox", { name: "Chat password", exact: true }).fill("fixture-only-password")
	await privacy.getByRole("textbox", { name: "Confirm chat password", exact: true }).fill("fixture-only-password")
	await privacy.getByRole("button", { name: "Make private", exact: true }).click()
	await privacy.waitFor({ state: "hidden" })
	await page.getByRole("link", { name: "Private chat", exact: true }).click()
	const unlock = page.getByRole("dialog", { name: "Unlock private chat", exact: true })
	await unlock.getByRole("textbox", { name: "Chat password", exact: true }).fill("fixture-only-password")
	await unlock.getByRole("button", { name: "Unlock", exact: true }).click()
	await page.waitForURL("**/chat?session=sidebar")
	await go("More")
	await page.getByRole("heading", { name: "More", exact: true }).waitFor()
	await more().getByRole("link", { name: "Media library", exact: true }).click()
	await page.getByRole("heading", { name: "Media library", exact: true }).waitFor()
	await menu()
	await page.getByLabel("Actions for Renamed from More", { exact: true }).click()
	await page.locator(".chat-session-options[open]").getByRole("button", { name: "Lock", exact: true }).click()
	await page.getByRole("link", { name: "Private chat", exact: true }).waitFor()
	assert.equal(new URL(page.url()).pathname, "/media")
	assert.equal(await page.evaluate(() => window.documentMarker), marker)
	await page.getByRole("button", { name: "Close menu", exact: true }).click()
	await go("More")
	await menu()
	await page.getByLabel("Actions for Private chat", { exact: true }).click()
	await page.locator(".chat-session-options[open]").getByRole("button", { name: "Delete chat", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Delete chat", exact: true })
		.getByRole("button", { name: "Delete chat", exact: true })
		.click()
	await wait(() => deleted)
	await page.getByRole("dialog", { name: "Delete chat", exact: true }).waitFor({ state: "hidden" })
	assert.equal(new URL(page.url()).pathname, "/more")
	await page.getByRole("button", { name: "Close menu", exact: true }).click()
	failPage = true
	await more().getByRole("link", { name: "Overview", exact: true }).click()
	await page.getByRole("button", { name: "Retry page", exact: true }).waitFor()
	assert.equal(new URL(page.url()).pathname, "/more")
	assert.equal(await page.evaluate(() => window.documentMarker), marker)
	failPage = false
	await page.getByRole("button", { name: "Retry page", exact: true }).click()
	await page.getByRole("heading", { name: "Overview", exact: true }).waitFor()
	await go("More")
	await more().getByRole("link", { name: "Desktop", exact: true }).click()
	await page.getByRole("button", { name: "Retry page", exact: true }).waitFor()
	assert.equal(new URL(page.url()).pathname, "/more")
	failModule = false
	await page.getByRole("button", { name: "Retry page", exact: true }).click()
	await page.getByRole("heading", { name: "Desktop", exact: true }).waitFor()
	assert.equal(await page.evaluate(() => window.documentMarker), marker)
	await go("More")
	// A newer explicit stay cancels a slow destination, even after it responds.
	holdPage = true
	await more().getByRole("link", { name: "Overview", exact: true }).click()
	await wait(() => !!pageRelease)
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("clara-navigate", { detail: { url: "/more" } })))
	holdPage = false
	pageRelease()
	await page.waitForFunction(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		return !Alpine.store("shell").navigating
	})
	assert.equal(new URL(page.url()).pathname, "/more")
	// Real editor guards retain a draft after a cancelled link or Back navigation.
	await more().getByRole("link", { name: "Skills", exact: true }).click()
	const name = page.getByRole("textbox", { name: "Skill name", exact: true })
	await name.fill("Unsaved skill")
	await withDialog("dismiss", () => go("More"))
	assert.equal(new URL(page.url()).pathname, "/skills")
	assert.equal(await name.inputValue(), "Unsaved skill")
	await withDialog("dismiss", () => page.goBack())
	await page.waitForURL("**/skills")
	assert.equal(await name.inputValue(), "Unsaved skill")
	// The original leave check ran before fetch. Editing during the load needs another check.
	await page.getByRole("button", { name: "Close menu", exact: true }).click()
	holdPage = true
	pageRelease = null
	await withDialog("accept", () =>
		page.evaluate(() => window.dispatchEvent(new CustomEvent("clara-navigate", { detail: { url: "/overview" } }))),
	)
	await wait(() => !!pageRelease)
	await name.fill("Newer unsaved skill")
	holdPage = false
	await withDialog("dismiss", () => {
		pageRelease()
		return Promise.resolve()
	})
	await page.waitForFunction(async () => {
		const { default: Alpine } = await import("/vendor/alpine.min.js")
		return !Alpine.store("shell").navigating
	})
	assert.equal(new URL(page.url()).pathname, "/skills")
	assert.equal(await name.inputValue(), "Newer unsaved skill")
	await withDialog("accept", () => go("More"))
	// An acknowledged create may finish after navigation, without pulling the user back.
	await go("Chat")
	holdCreate = true
	await page.getByRole("button", { name: "New chat", exact: true }).click()
	await wait(() => !!createRelease)
	await menu()
	await page
		.getByRole("navigation", { name: "Clara", exact: true })
		.getByRole("link", { name: "Calendar", exact: true })
		.click()
	await page.getByRole("heading", { name: "Calendar", exact: true }).waitFor()
	createRelease()
	await page.getByRole("link", { name: "Open new chat", exact: true }).waitFor()
	assert.equal(new URL(page.url()).pathname, "/calendar")
	assert.equal(writes.filter((write) => write.method === "POST").length, 1)
	await page.getByRole("button", { name: "Dismiss", exact: true }).click()
	await go("More")
	sockets[0].close({ code: 1001, reason: "Fixture reconnect" })
	await status.waitFor()
	await wait(() => sockets.length === 2)
	sockets[1].send(JSON.stringify({ type: "hello", instance: "global-live" }))
	await status.waitFor({ state: "hidden" })
	assert.equal(await page.evaluate(() => window.documentMarker), marker)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: global sidebar actions/live recovery; failed page/module retry; stale navigation and accepted create retention.",
	)
} finally {
	await fixture.close()
}
