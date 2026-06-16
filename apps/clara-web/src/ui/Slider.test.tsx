// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Slider } from "./Slider"

describe("ui/Slider", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders an accessible slider at its value", async () => {
		view = await renderUi(
			<Slider value={0.7} onChange={() => undefined} min={0} max={2} aria-label="Temperature" />,
		)
		const slider = view.container.querySelector('[role="slider"]')
		expect(slider).toBeTruthy()
		expect(slider?.getAttribute("aria-valuenow")).toBe("0.7")
	})
})
