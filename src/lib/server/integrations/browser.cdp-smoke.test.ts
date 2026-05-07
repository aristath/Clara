import { existsSync } from "node:fs"
import { afterAll, describe, expect, it } from "vitest"
import { browserClick, browserClose, browserObserve, browserOpen, browserType } from "./browser"

const hasChromium = Boolean(process.env.ASSISTANT_BROWSER_EXECUTABLE) ||
	["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].some((path) => existsSync(path))

const run = hasChromium ? describe : describe.skip
const userId = `browser-smoke-${process.pid}`

run("CDP browser smoke", () => {
	afterAll(async () => {
		await browserClose(userId)
	})

	it("opens, observes, types, and clicks a local data page", async () => {
		const html = encodeURIComponent(`
			<!doctype html>
			<title>CDP Smoke</title>
			<label>Search <input id="q" /></label>
			<button id="go" onclick="document.body.dataset.clicked = document.querySelector('#q').value; document.querySelector('#out').textContent = document.body.dataset.clicked">Go</button>
			<p id="out">waiting</p>
		`)

		const opened = await browserOpen(userId, `data:text/html,${html}`)
		expect(opened.title).toBe("CDP Smoke")
		expect(opened.elements.some((el) => el.label.includes("Search"))).toBe(true)

		await browserType(userId, { selector: "#q" }, "hello browser")
		await browserClick(userId, { selector: "#go" })
		const observed = await browserObserve(userId)

		expect(observed.text).toContain("hello browser")
	})
})
