/* global document */
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { createServer } from "node:http"
import { nativeFixture } from "./native-fixture.mjs"

const exports = []
// Chromium downloads run outside page routing, like Android's native downloader.
const api = createServer((request, response) => {
	const url = new URL(request.url, "http://fixture")
	if (!url.pathname.endsWith("/export")) {
		response.writeHead(503)
		response.end()
		return
	}
	const format = url.searchParams.get("format")
	exports.push(format)
	response.writeHead(200, {
		"content-type": format === "pdf" ? "application/pdf" : "text/markdown; charset=utf-8",
		"content-disposition":
			'attachment; filename="clara-chat-export-test.' + (format === "pdf" ? "pdf" : "md") + '"',
	})
	response.end(format === "pdf" ? "%PDF-1.7\nfixture" : "# Export test\n\n## You\n\nMessage 0\n")
})
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve))
const fixture = await nativeFixture({ coreBaseUrl: "http://127.0.0.1:" + api.address().port })
try {
	const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = []
	let locked = false,
		archived = false
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => errors.push(error.message))
	await page.routeWebSocket("**/api/live/ws", (socket) =>
		socket.send(JSON.stringify({ type: "hello", instance: "exports" })),
	)
	await page.route("**/api/**", (route) => {
		const url = new URL(route.request().url()),
			path = url.pathname,
			json = (body) => route.fulfill({ json: body })
		if (path === "/api/auth/status") return json({ authenticated: true, activeUserId: "fixture", users: [] })
		if (path === "/api/settings") return json({ defaultModel: "fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { models: ["fixture"] } })
		if (path === "/api/sessions") return json([])
		if (path === "/api/sessions/export-test")
			return json({ id: "export-test", name: "Export test", locked, archived_at: archived ? 1 : null })
		if (path.endsWith("/messages"))
			return json(
				Array.from({ length: 14 }, (_, i) => ({
					id: i + 1,
					role: i % 2 ? "assistant" : "user",
					content: { version: 1, parts: [{ type: "text", text: "Message " + i }] },
				})),
			)
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		if (path.endsWith("/export")) {
			return route.continue()
		}
		return json([])
	})
	const open = async () => {
		await page.getByRole("button", { name: "Chat options", exact: true }).click()
		return page.getByRole("dialog", { name: "Chat options", exact: true })
	}
	await page.goto(`http://127.0.0.1:${fixture.port}/chat?session=export-test`)
	await page.getByText("Message 13", { exact: true }).waitFor()
	assert.equal(await page.locator(".chat-history").getByText("Message 0", { exact: true }).count(), 0)
	const draft = page.locator(".chat-composer textarea")
	await draft.fill("Unfinished reply kept during export")
	for (const [label, format, extension] of [
		["Export Markdown", "markdown", "md"],
		["Export PDF", "pdf", "pdf"],
	]) {
		const menu = await open(),
			link = menu.getByRole("link", { name: label, exact: true })
		assert.equal(await link.getAttribute("href"), "/api/sessions/export-test/export?format=" + format)
		const pending = page.waitForEvent("download")
		await link.click()
		const download = await pending
		assert.equal(download.suggestedFilename(), "clara-chat-export-test." + extension)
		const target = join(fixture.directory, "export." + extension)
		await download.saveAs(target)
		assert.equal(await download.failure(), null)
		assert((await readFile(target, "utf8")).startsWith(format === "pdf" ? "%PDF-" : "# Export test"))
		assert.equal(new URL(page.url()).pathname, "/chat")
		assert.equal(await draft.inputValue(), "Unfinished reply kept during export")
	}
	assert.deepEqual(exports, ["markdown", "pdf"])
	archived = true
	await page.reload()
	await page.getByText("Message 13", { exact: true }).waitFor()
	let menu = await open()
	assert.notEqual(
		await menu.getByRole("link", { name: "Export PDF", exact: true }).getAttribute("aria-disabled"),
		"true",
	)
	await page.keyboard.press("Escape")
	locked = true
	await page.reload()
	menu = await open()
	const disabled = menu.getByText("Export PDF", { exact: true })
	await page.waitForFunction(() => document.querySelector('.chat-export[aria-disabled="true"]') !== null)
	assert.equal(await disabled.getAttribute("href"), null)
	await disabled.click()
	assert.deepEqual(exports, ["markdown", "pdf"])
	assert.deepEqual(errors, [])
	console.log(
		"PASS: Markdown/PDF links download correctly named files through the existing app path; older history need not be mounted, archived chats remain exportable, locked chats are disabled, and downloads leave the chat open.",
	)
} finally {
	await fixture.close()
	await new Promise((resolve) => api.close(resolve))
}
