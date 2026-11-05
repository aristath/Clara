/* global document, window */
import { chromium } from "playwright-core"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
const { listen } = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"))
const browser = await chromium.launch({ headless: true })
try {
	const context = await browser.newContext({ viewport: { width: 390, height: 844 } }),
		page = await context.newPage(),
		errors = [],
		writes = [],
		sockets = []
	let profile = "one",
		failRegistration = true,
		failModuleLoad = true,
		moduleLoads = 0,
		unread = true,
		holdList = false,
		releaseList
	page.on("pageerror", (error) => errors.push(error.message))
	await page.addInitScript(() => {
		window.notificationDocument = crypto.randomUUID()
		window.permissionRequests = 0
		window.Notification = class {
			static permission = localStorage.getItem("fixture.permission") || "default"
			static async requestPermission() {
				window.permissionRequests++
				this.permission = "granted"
				localStorage.setItem("fixture.permission", "granted")
				return "granted"
			}
		}
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		sockets.push(socket)
	})
	// The UI lifecycle is tested against a controlled Firebase boundary. Shared browser/worker
	// tests separately exercise the SDK registration, binding verification and click destination.
	await page.route("**/generated/notifications.min.js", (route) => {
		moduleLoads++
		if (failModuleLoad) {
			failModuleLoad = false
			return route.fulfill({ status: 503, contentType: "application/javascript", body: "" })
		}
		return route.fulfill({
			contentType: "application/javascript",
			body: `
   export async function syncBrowserPush(user){
    const response=await fetch('/api/push/subscriptions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'installation',fid:'fixture-fid',platform:'web',userId:user})})
    if(!response.ok)throw new Error('Registration interrupted')
    localStorage.setItem('clara.push.enabled.'+user,'true');localStorage.removeItem('clara.push.pending.'+user)
   }
   export async function enableBrowserPush(user,permission){if(await permission!=='granted')throw new Error('Permission denied');localStorage.setItem('clara.push.pending.'+user,'true');await syncBrowserPush(user)}
   export async function disableBrowserPush(user){const response=await fetch('/api/push/subscriptions',{method:'DELETE',headers:{'content-type':'application/json'},body:JSON.stringify({id:'installation',userId:user})});if(!response.ok)throw new Error('Disable interrupted');localStorage.removeItem('clara.push.enabled.'+user);localStorage.removeItem('clara.push.pending.'+user)}
  `,
		})
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({ authenticated: true, activeUserId: profile, canInspectSubconscious: false, users: [] })
		if (path === "/api/settings") return json({ defaultModel: "fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { models: ["fixture"] } })
		if (path === "/api/skills") return json([])
		if (path === "/api/system/metrics")
			return json({
				sampledAt: Date.now(),
				subconsciousActive: false,
				gpus: [],
				ram: { loadPercent: 10 },
				cpuLoadPercent: 10,
				cpuTemperatureCelsius: 50,
			})
		if (path === "/api/sessions") {
			const snapshot = url.searchParams.has("archived")
				? []
				: [
						{ id: "other-chat", name: "Other chat", unread },
						{ id: "live-fixture", name: "Current chat", unread: false },
					]
			if (holdList) {
				holdList = false
				await new Promise((resolve) => (releaseList = resolve))
			}
			return json(snapshot)
		}
		if (path === "/api/sessions/live-fixture")
			return json({ id: "live-fixture", name: "Current chat", locked: false })
		if (path === "/api/sessions/live-fixture/messages") return json([])
		if (path === "/api/sessions/live-fixture/reactions") return json({})
		if (path === "/api/sessions/live-fixture/context") return json({ ok: true })
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		if (path === "/api/push/subscriptions") {
			writes.push({ method: request.method(), body: request.postDataJSON() })
			return failRegistration ? json({ message: "unavailable" }, 503) : json({ ok: true })
		}
		return json({ message: "Unhandled fixture: " + path }, 404)
	})
	await page.goto("http://" + listen + "/chat?session=live-fixture")
	const connection = page.getByRole("status", { name: "Live connection", exact: true })
	await connection.getByText("Connecting…", { exact: true }).waitFor()
	sockets[0].send(JSON.stringify({ type: "hello", instance: "notifications-instance" }))
	await connection.waitFor({ state: "hidden" })
	assert.equal(moduleLoads, 0)
	const controls = page.locator(".chat-controls"),
		dialog = page.locator(".chat-control-dialog")
	const settings = async () => {
		await controls.getByRole("button", { name: "Chat options", exact: true }).click()
		await controls.getByRole("button", { name: "Chat settings", exact: true }).click()
	}
	await settings()
	await dialog.getByRole("button", { name: "Enable notifications", exact: true }).click()
	await dialog.getByText("Waiting to connect. Registration retries automatically.", { exact: true }).waitFor()
	assert.equal(await page.evaluate(() => window.permissionRequests), 1)
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.push.pending.one")), "true")
	await page.reload()
	while (sockets.length < 2) await page.waitForTimeout(10)
	sockets.at(-1).send(JSON.stringify({ type: "hello", instance: "notifications-instance" }))
	await settings()
	await dialog.getByText("Registration interrupted", { exact: true }).waitFor()
	await dialog.getByText("Waiting to connect. Registration retries automatically.", { exact: true }).waitFor()
	assert.equal(await page.evaluate(() => window.permissionRequests), 0)
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.push.enabled.one")), null)
	failRegistration = false
	await dialog.getByRole("button", { name: "Retry notification registration", exact: true }).click()
	await dialog.getByText("Notifications enabled on this device.", { exact: true }).waitFor()
	assert.deepEqual(writes.at(-1).body, { id: "installation", fid: "fixture-fid", platform: "web", userId: "one" })
	const before = writes.length
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction(() =>
		[...document.querySelectorAll(".chat-control-dialog button")].some(
			(button) => button.textContent === "Disable notifications" && !button.disabled,
		),
	)
	assert.ok(writes.length > before)
	assert.equal(await page.evaluate(() => window.permissionRequests), 0)
	await dialog.getByRole("button", { name: "Close chat dialog", exact: true }).click()
	await page.reload()
	while (sockets.length < 3) await page.waitForTimeout(10)
	sockets.at(-1).send(JSON.stringify({ type: "hello", instance: "notifications-instance" }))
	await settings()
	await dialog.getByText("Notifications enabled on this device.", { exact: true }).waitFor()
	assert.equal(await page.evaluate(() => window.permissionRequests), 0)
	await dialog.getByRole("button", { name: "Disable notifications", exact: true }).click()
	await dialog.getByRole("button", { name: "Enable notifications", exact: true }).waitFor()
	assert.equal(writes.at(-1).method, "DELETE")
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.push.enabled.one")), null)
	await dialog.getByRole("button", { name: "Enable notifications", exact: true }).click()
	await dialog.getByText("Notifications enabled on this device.", { exact: true }).waitFor()
	const previousDocument = await page.evaluate(() => window.notificationDocument),
		previousProfileSockets = sockets.length
	profile = "two"
	await page.evaluate(() => window.dispatchEvent(new Event("clara-authenticated")))
	await page.waitForFunction((previous) => window.notificationDocument !== previous, previousDocument)
	while (sockets.length === previousProfileSockets) await page.waitForTimeout(10)
	sockets.at(-1).send(JSON.stringify({ type: "hello", instance: "notifications-instance" }))
	await settings()
	await dialog.getByRole("button", { name: "Enable notifications", exact: true }).waitFor()
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.push.enabled.two")), null)
	assert.equal(await page.evaluate(() => localStorage.getItem("clara.push.enabled.one")), "true")
	await dialog.getByRole("button", { name: "Close chat dialog", exact: true }).click()
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.locator('.chat-menu a[href="/chat?session=other-chat"] [aria-label="Unread replies"]').waitFor()
	holdList = true
	await page.evaluate(() => window.dispatchEvent(new Event("chat-sessions-changed")))
	while (!releaseList) await page.waitForTimeout(10)
	unread = false
	sockets.at(-1).send(
		JSON.stringify({
			type: "activity",
			id: "activity",
			seq: 1,
			event: { seq: 1, type: "chat.read-state.updated", event: { sessionId: "other-chat" } },
		}),
	)
	await page.waitForTimeout(30)
	releaseList()
	await page
		.locator('.chat-menu a[href="/chat?session=other-chat"] [aria-label="Unread replies"]')
		.waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Close menu", exact: true }).click()
	const previousSockets = sockets.length
	sockets.at(-1).close({ code: 1001, reason: "test disconnect" })
	await connection.waitFor()
	while (sockets.length === previousSockets) await page.waitForTimeout(10)
	sockets.at(-1).send(JSON.stringify({ type: "hello", instance: "notifications-instance" }))
	await connection.waitFor({ state: "hidden" })
	assert.deepEqual(errors, [])
	// The Android bridge uses its existing permission/registration flow, without Firebase in the page.
	const bridgePage = await context.newPage()
	let bridgeModules = 0
	await bridgePage.addInitScript(() => {
		window.bridgeEnables = 0
		window.bridgeDisables = 0
		window.bridgeState = "disabled"
		window.ClaraNotifications = {
			status: () => window.bridgeState,
			enable: () => {
				window.bridgeEnables++
				window.bridgeState = "enabled"
			},
			disable: () => {
				window.bridgeDisables++
				window.bridgeState = "disabled"
			},
		}
	})
	await bridgePage.route("**/generated/notifications.min.js", () => {
		bridgeModules++
		throw new Error("Bridge must not load browser Firebase")
	})
	await bridgePage.route("**/api/**", (route) =>
		route.fulfill({
			json:
				new URL(route.request().url()).pathname === "/api/auth/status"
					? { authenticated: true, activeUserId: "bridge", users: [] }
					: [],
		}),
	)
	await bridgePage.routeWebSocket("**/api/live/ws", (socket) =>
		socket.send(JSON.stringify({ type: "hello", instance: "bridge" })),
	)
	await bridgePage.goto("http://" + listen + "/chat")
	await bridgePage.getByRole("button", { name: "Chat options", exact: true }).click()
	await bridgePage.getByRole("button", { name: "Chat settings", exact: true }).click()
	await bridgePage.getByRole("button", { name: "Enable notifications", exact: true }).click()
	await bridgePage.getByText("Notifications enabled on this device.", { exact: true }).waitFor()
	assert.equal(await bridgePage.evaluate(() => window.bridgeEnables), 1)
	await bridgePage.getByRole("button", { name: "Disable notifications", exact: true }).click()
	assert.equal(await bridgePage.evaluate(() => window.bridgeDisables), 1)
	assert.equal(bridgeModules, 0)
	await bridgePage.close()
	console.log(
		"PASS: explicit permission; interrupted module-load recovery; durable pending registration and retry; focus/reload renewal without re-prompt; installation revocation; profile isolation; Android bridge; live connecting/reconnect feedback and unread refresh during an in-flight sidebar read.",
	)
} finally {
	await browser.close()
}
