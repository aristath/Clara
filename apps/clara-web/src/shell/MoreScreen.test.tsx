// @vitest-environment jsdom
import { act } from "react"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { MoreScreen } from "./MoreScreen"
import { MORE_NAV } from "./nav-items"

function LocationProbe() {
	const location = useLocation()
	return <span data-testid="location">{location.pathname}</span>
}

describe("shell/MoreScreen", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("lists every non-promoted destination", async () => {
		view = await renderUi(
			<MemoryRouter initialEntries={["/more"]}>
				<MoreScreen />
			</MemoryRouter>,
		)
		for (const item of MORE_NAV) {
			expect(view.container.textContent).toContain(item.label)
		}
	})

	it("navigates to a destination when tapped", async () => {
		view = await renderUi(
			<MemoryRouter initialEntries={["/more"]}>
				<MoreScreen />
				<LocationProbe />
			</MemoryRouter>,
		)
		const tasks = [...view.container.querySelectorAll("button")].find((node) =>
			node.textContent?.includes("Playbooks"),
		)
		act(() => {
			tasks?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		expect(view.container.querySelector("[data-testid='location']")?.textContent).toBe("/playbooks")
	})
})
