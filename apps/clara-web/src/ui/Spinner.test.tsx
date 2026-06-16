// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Spinner } from "./Spinner"

describe("ui/Spinner", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders an indicator element", async () => {
		view = await renderUi(<Spinner aria-label="Loading" />)
		expect(view.container.querySelector("span,svg")).toBeTruthy()
	})
})
