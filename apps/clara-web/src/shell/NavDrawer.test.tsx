// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { NavDrawer } from "./NavDrawer"

vi.mock("../components/ProfileSwitcher", () => ({
	ProfileSwitcher: () => <span>profile</span>,
}))

describe("shell/NavDrawer", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders the primary destinations and a More entry when open", async () => {
		view = await renderUi(
			<NavDrawer opened onClose={() => undefined} currentPath="/chat" dark onNavigate={() => undefined} />,
		)
		expect(document.body.textContent).toContain("Chat")
		expect(document.body.textContent).toContain("Calendar")
		expect(document.body.textContent).toContain("Todos")
		expect(document.body.textContent).toContain("More")
	})

	it("navigates when a destination is tapped", async () => {
		const onNavigate = vi.fn()
		view = await renderUi(
			<NavDrawer opened onClose={() => undefined} currentPath="/chat" dark onNavigate={onNavigate} />,
		)
		const calendar = [...document.body.querySelectorAll("button")].find((node) =>
			node.textContent?.includes("Calendar"),
		)
		calendar?.click()
		expect(onNavigate).toHaveBeenCalledWith("/calendar")
	})

	it("stays hidden when closed", async () => {
		view = await renderUi(
			<NavDrawer
				opened={false}
				onClose={() => undefined}
				currentPath="/chat"
				dark
				onNavigate={() => undefined}
			/>,
		)
		expect(document.body.textContent).not.toContain("Calendar")
	})
})
