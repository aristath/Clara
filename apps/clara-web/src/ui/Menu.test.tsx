// @vitest-environment jsdom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Menu } from "./Menu"

describe("ui/Menu", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders its trigger and keeps items hidden until opened", async () => {
		view = await renderUi(
			<Menu trigger={<button type="button">open</button>} items={[{ key: "rename", label: "Rename" }]} />,
		)
		expect(view.container.textContent).toContain("open")
		expect(document.body.textContent).not.toContain("Rename")
	})

	it("reveals items and fires their handler on click", async () => {
		const onClick = vi.fn()
		view = await renderUi(
			<Menu
				trigger={<button type="button">open</button>}
				items={[{ key: "rename", label: "Rename", onClick }]}
			/>,
		)
		act(() => {
			view?.container.querySelector("button")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 60))
		})
		const item = [...document.body.querySelectorAll("button,[role='menuitem']")].find((node) =>
			node.textContent?.includes("Rename"),
		)
		expect(item).toBeTruthy()
		act(() => {
			;(item as HTMLElement).click()
		})
		expect(onClick).toHaveBeenCalledOnce()
	})
})
