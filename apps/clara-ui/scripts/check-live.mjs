/* global window */
import { chromium } from "playwright-core"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
const { listen } = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"))
const browser = await chromium.launch({ headless: true })
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		sockets = [],
		errors = []
	let unread = true,
		holdList = false,
		releaseList
	page.on("pageerror", (error) => errors.push(error.message))
	await page.routeWebSocket("**/api/live/ws", (socket) => sockets.push(socket))
	await page.route("**/api/**", async (route) => {
		const url = new URL(route.request().url()),
			path = url.pathname,
			json = (body) => route.fulfill({ json: body })
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: "fixture", users: [] })
		if (path === "/api/settings") return json({ defaultModel: "fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { models: ["fixture"] } })
		if (path === "/api/sessions") {
			const rows = url.searchParams.has("archived")
				? []
				: [
						{ id: "other", name: "Other chat", unread },
						{ id: "current", name: "Current chat", unread: false },
					]
			if (holdList) {
				holdList = false
				await new Promise((resolve) => (releaseList = resolve))
			}
			return json(rows)
		}
		if (path === "/api/sessions/current") return json({ id: "current", name: "Current chat", locked: false })
		if (path.endsWith("/context")) return json({ ok: true })
		if (path.endsWith("/reactions")) return json({})
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		if (path === "/api/system/metrics")
			return json({ sampledAt: 1, subconsciousActive: false, gpus: [], ram: { loadPercent: 10 } })
		return json([])
	})
	await page.goto("http://" + listen + "/chat?session=current")
	const status = page.getByRole("status", { name: "Live connection", exact: true })
	await status.getByText("Connecting…", { exact: true }).waitFor()
	sockets[0].send(JSON.stringify({ type: "hello", instance: "live-fixture" }))
	await status.waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	const badge = page.locator('.chat-menu a[href="/chat?session=other"] [aria-label="Unread replies"]')
	await badge.waitFor()
	holdList = true
	await page.evaluate(() => window.dispatchEvent(new Event("chat-sessions-changed")))
	while (!releaseList) await page.waitForTimeout(10)
	unread = false
	sockets[0].send(
		JSON.stringify({
			type: "activity",
			id: "activity",
			seq: 1,
			event: { seq: 1, type: "chat.read-state.updated", event: { sessionId: "other" } },
		}),
	)
	await page.waitForTimeout(30)
	releaseList()
	await badge.waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Close menu", exact: true }).click()
	sockets[0].close({ code: 1001, reason: "Reconnect test" })
	await status.waitFor()
	while (sockets.length < 2) await page.waitForTimeout(10)
	sockets[1].send(JSON.stringify({ type: "hello", instance: "live-fixture" }))
	await status.waitFor({ state: "hidden" })
	assert.deepEqual(errors, [])
	console.log(
		"PASS: live connecting/disconnected feedback, successful reconnect, and cross-device unread changes retained across an in-flight sidebar request.",
	)
} finally {
	await browser.close()
}
