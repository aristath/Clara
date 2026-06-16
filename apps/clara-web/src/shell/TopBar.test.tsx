// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { TopBar } from "./TopBar"

describe("shell/TopBar", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("shows the screen title when given one", async () => {
		view = await renderUi(
			<TopBar title="Calendar" dark onOpenNav={() => undefined} onToggleTheme={() => undefined} />,
		)
		expect(view.container.textContent).toContain("Calendar")
	})

	it("opens navigation when the menu button is pressed", async () => {
		const onOpenNav = vi.fn()
		view = await renderUi(<TopBar title="" dark onOpenNav={onOpenNav} onToggleTheme={() => undefined} />)
		view.container
			.querySelector('button[aria-label="Open navigation"]')
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		expect(onOpenNav).toHaveBeenCalledOnce()
	})

	it("toggles theme from the theme button", async () => {
		const onToggleTheme = vi.fn()
		view = await renderUi(<TopBar title="" dark onOpenNav={() => undefined} onToggleTheme={onToggleTheme} />)
		view.container
			.querySelector('button[aria-label="Light mode"]')
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		expect(onToggleTheme).toHaveBeenCalledOnce()
	})
})
