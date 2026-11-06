/* global document, window, customElements, getComputedStyle */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = []
	page.on("pageerror", (e) => errors.push(e.message))
	await page.route("**/api/**", (route) =>
		route.fulfill({
			json:
				new URL(route.request().url()).pathname === "/api/auth/status"
					? { authenticated: false, users: [] }
					: [],
		}),
	)
	await page.routeWebSocket("**/api/live/ws", (s) => s.close())
	await page.goto("http://127.0.0.1:" + port + "/chat")
	await page.addScriptTag({ type: "module", url: "/generated/editor.min.js" })
	await page.evaluate(async () => {
		await customElements.whenDefined("clara-code-editor")
		document.body.replaceChildren()
		const editor = document.createElement("clara-code-editor")
		window.editor = editor
		window.documentChanges = []
		window.doc = {
			id: "one.js",
			filename: "one.js",
			language: "javascript",
			value: "const value = 1;",
			label: "Playbook file",
		}
		editor.addEventListener("document-change", (event) => {
			window.documentChanges.push(event.detail)
			window.doc = { ...window.doc, value: event.detail.value }
			void editor.setDocument(window.doc)
		})
		document.body.append(editor)
		await editor.setDocument(window.doc)
	})
	const input = page.getByRole("textbox", { name: "Playbook file", exact: true })
	await input.waitFor()
	await input.click()
	await page.keyboard.press("Control+End")
	await page.keyboard.type("\n// appended")
	assert.ok((await input.textContent()).includes("appended"))
	assert.equal(await page.evaluate(() => window.documentChanges.at(-1).id), "one.js")
	const textBeforeTheme = await input.textContent(),
		changesBeforeTheme = await page.evaluate(() => window.documentChanges.length),
		darkBackground = await page
			.locator(".cm-editor")
			.evaluate((element) => getComputedStyle(element).backgroundColor)
	await page.evaluate(() => {
		document.documentElement.dataset.claraTheme = "light"
		window.dispatchEvent(new CustomEvent("clara-theme-changed", { detail: { theme: "light" } }))
	})
	assert.equal(await input.textContent(), textBeforeTheme)
	assert.equal(await page.evaluate(() => window.documentChanges.length), changesBeforeTheme)
	assert.notEqual(
		await page.locator(".cm-editor").evaluate((element) => getComputedStyle(element).backgroundColor),
		darkBackground,
	)
	await page.keyboard.press("Control+z")
	assert.equal((await input.textContent()).includes("appended"), false)
	await page.keyboard.press("Control+f")
	await page.locator('.cm-search input[name="search"]').waitFor()
	await page.keyboard.press("Escape")
	await page.evaluate(async () => {
		window.doc = { ...window.doc, disabled: true }
		await window.editor.setDocument(window.doc)
	})
	assert.equal(await input.getAttribute("contenteditable"), "false")
	await page.evaluate(async () => {
		window.doc = {
			id: "two.js",
			filename: "two.js",
			language: "javascript",
			value: "const another = 2;",
			label: "Playbook file",
		}
		await window.editor.setDocument(window.doc)
	})
	await page.waitForFunction(() => document.querySelector(".cm-content").textContent === "const another = 2;")
	assert.ok(
		(await page.locator(".cm-content span").count()) > 0,
		"syntax highlighting survives a same-language document switch",
	)
	await input.click()
	await page.keyboard.press("Control+End")
	await page.keyboard.type("// second")
	assert.equal(await page.evaluate(() => window.documentChanges.at(-1).id), "two.js")
	await page.evaluate(async () => {
		const editor = window.editor
		editor.remove()
		document.body.append(editor)
		await editor.setDocument(window.doc)
	})
	await input.waitFor()
	assert.deepEqual(errors, [])
	await page.screenshot({ path: "/tmp/clara-native-code-editor-phone.png" })
	console.log(
		"PASS: native CodeMirror typing, theme changes without draft/history loss, parent updates, document ownership, undo, search, read-only state, syntax and reconnect; isolated fixture.",
	)
} finally {
	await fixture.close()
}
