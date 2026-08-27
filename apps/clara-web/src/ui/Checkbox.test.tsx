// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Checkbox } from "./Checkbox"

describe("ui/Checkbox", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("reflects its checked state and reports toggles", async () => {
		const onChange = vi.fn()
		view = await renderUi(
			<Checkbox checked={false} onChange={onChange} label="All day" aria-label="Toggle all day" />,
		)
		const box = view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')
		expect(box?.checked).toBe(false)
		expect(box?.getAttribute("aria-label")).toBe("Toggle all day")
		box?.click()
		expect(onChange).toHaveBeenCalledWith(true)
	})
})
