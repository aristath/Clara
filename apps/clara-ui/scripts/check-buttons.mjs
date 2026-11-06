/* global document, getComputedStyle */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"

const fixture = await nativeFixture()
try {
	// Render the actual page CSS without starting unrelated API workflows.
	const page = await fixture.browser.newPage({ javaScriptEnabled: false })
	const variants = ["", "button-blue", "button-red", "button-green", "button-amber"]
	const contexts = [
		["/chat", "chat-workspace", "chat-control-dialog"],
		["/calendar", "calendar-page", "calendar-sheet calendar-fields"],
		["/todos", "todos-page", "todo-sheet calendar-fields"],
		["/media", "workbench-page", "workbench-dialog"],
		["/playbooks", "playbooks-page", "playbooks-dialog"],
		["/settings/runtime", "workbench-page", "workbench-dialog"],
	]
	let expected
	for (const width of [320, 1280]) {
		await page.setViewportSize({ width, height: 900 })
		for (const [path, ...classes] of contexts) {
			await page.goto(`http://127.0.0.1:${fixture.port}${path}`)
			for (const theme of ["dark", "light"]) {
				await page.evaluate(
					({ theme, classes, variants }) => {
						document.documentElement.dataset.claraTheme = theme
						document.querySelector("#button-probe")?.remove()
						const probe = document.createElement("section")
						probe.id = "button-probe"
						probe.style.cssText =
							"position:fixed;inset:0;z-index:100;background:var(--clara-background);overflow:auto;padding:1rem;box-sizing:border-box"
						for (const context of classes) {
							const group = document.createElement("div")
							group.className = context
							// Keep dialog geometry out of this comparison of the button rules.
							group.style.cssText =
								"position:static;display:flex;flex-wrap:wrap;gap:.5rem;width:auto;margin:0 0 1rem;padding:1rem;font-size:14px"
							for (const variant of variants) {
								const button = document.createElement("button")
								button.type = "button"
								button.className = variant
								button.textContent = variant.replace("button-", "") || "Default"
								group.append(button)
							}
							probe.append(group)
						}
						document.body.append(probe)
					},
					{ theme, classes, variants },
				)
				await page.mouse.move(0, 0)
				const buttons = page.locator("#button-probe button")
				const styles = await buttons.evaluateAll((buttons) =>
					buttons.map((button) => {
						const style = getComputedStyle(button),
							box = button.getBoundingClientRect()
						const rgb = (color) => {
							const canvas = document.createElement("canvas"),
								context = canvas.getContext("2d")
							context.fillStyle = color
							context.fillRect(0, 0, 1, 1)
							return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3)
						}
						const luminance = (color) =>
							rgb(color)
								.map((v) => v / 255)
								.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
								.reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
						const a = luminance(style.color),
							b = luminance(style.backgroundColor)
						return {
							color: style.color,
							background: style.backgroundColor,
							border: style.borderTopWidth,
							radius: style.borderRadius,
							padding: style.padding,
							height: box.height,
							contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
						}
					}),
				)
				for (const style of styles) {
					assert.equal(style.radius, "6px", `${path}: shared radius`)
					assert.equal(style.border, "1px", `${path}: shared border`)
					assert.ok(style.height >= 44, `${path}: touch target`)
					assert.ok(style.contrast >= 4.5, `${path} ${theme}: readable text (${style.contrast})`)
				}
				assert.deepEqual(styles.slice(0, 5), styles.slice(5), `${path}: page and dialog buttons agree`)
				assert.deepEqual(styles[0], styles[1], "Unclassified buttons use the blue default")
				expected ??= {}
				if (expected[theme]) assert.deepEqual(styles, expected[theme], `${path}: page-independent styling`)
				else expected[theme] = styles
				await buttons.first().hover()
				assert.notEqual(
					await buttons.first().evaluate((button) => getComputedStyle(button).backgroundColor),
					styles[0].background,
				)
				await buttons.first().evaluate((button) => {
					button.disabled = true
				})
				assert.equal(await buttons.first().evaluate((button) => getComputedStyle(button).opacity), "0.45")
				assert.equal(
					await buttons.first().evaluate((button) => getComputedStyle(button).backgroundColor),
					styles[0].background,
				)
				if (path === "/settings/runtime" && width === 320)
					await page.screenshot({ path: `/tmp/clara-buttons-${theme}.png` })
			}
		}
	}
	console.log(
		"PASS: four button colors, blue default, shared page/dialog geometry, readable themes, hover/disabled states and intrinsic mobile layout.",
	)
} finally {
	await fixture.close()
}
