// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { IconButton } from "./IconButton"

describe("ui/IconButton", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("exposes its aria-label", async () => {
		view = await renderUi(
			<IconButton aria-label="Open menu">
				<span>icon</span>
			</IconButton>,
		)
		expect(view.container.querySelector('button[aria-label="Open menu"]')).toBeTruthy()
	})

	it("fires onClick when pressed", async () => {
		const onClick = vi.fn()
		view = await renderUi(
			<IconButton aria-label="Go" onClick={onClick}>
				<span>icon</span>
			</IconButton>,
		)
		view.container.querySelector("button")?.click()
		expect(onClick).toHaveBeenCalledOnce()
	})

	it("does not fire onClick when disabled", async () => {
		const onClick = vi.fn()
		view = await renderUi(
			<IconButton aria-label="Go" disabled onClick={onClick}>
				<span>icon</span>
			</IconButton>,
		)
		view.container.querySelector("button")?.click()
		expect(onClick).not.toHaveBeenCalled()
	})
})
