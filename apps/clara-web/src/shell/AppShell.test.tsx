// @vitest-environment jsdom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { AppShell } from "./AppShell"

vi.mock("../components/ProfileSwitcher", () => ({
	ProfileSwitcher: () => <span>profile</span>,
}))

async function flush() {
	// Mantine's Drawer mounts/unmounts its portal across a transition; wait long
	// enough for both the enter and exit animations to settle.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 400))
	})
}

async function openNav(view: RenderResult) {
	act(() => {
		view.container
			.querySelector('button[aria-label="Open navigation"]')
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
	await flush()
}

async function clickInBody(label: string) {
	const node = [...document.body.querySelectorAll("button")].find((item) => item.textContent?.includes(label))
	act(() => {
		node?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
	await flush()
}

describe("shell/AppShell", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders the routed content", async () => {
		view = await renderUi(
			<AppShell title="Clara" dark currentPath="/chat" onToggleTheme={() => undefined} onNavigate={() => true}>
				<span>page body</span>
			</AppShell>,
		)
		expect(view.container.textContent).toContain("page body")
	})

	it("navigates and closes the drawer on a primary destination", async () => {
		const onNavigate = vi.fn(() => true)
		view = await renderUi(
			<AppShell title="Clara" dark currentPath="/chat" onToggleTheme={() => undefined} onNavigate={onNavigate}>
				<span>page body</span>
			</AppShell>,
		)
		await openNav(view)
		expect(document.body.textContent).toContain("Calendar")
		await clickInBody("Calendar")
		expect(onNavigate).toHaveBeenCalledWith("/calendar")
		expect(document.body.textContent).not.toContain("Calendar")
	})

	it("keeps the drawer open when navigation is vetoed", async () => {
		const onNavigate = vi.fn(() => false)
		view = await renderUi(
			<AppShell title="Clara" dark currentPath="/chat" onToggleTheme={() => undefined} onNavigate={onNavigate}>
				<span>page body</span>
			</AppShell>,
		)
		await openNav(view)
		await clickInBody("Calendar")
		expect(onNavigate).toHaveBeenCalledWith("/calendar")
		expect(document.body.textContent).toContain("Calendar")
	})
})
