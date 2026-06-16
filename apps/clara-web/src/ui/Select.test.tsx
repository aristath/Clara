// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Select } from "./Select"

describe("ui/Select", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("shows the selected option's label", async () => {
		view = await renderUi(
			<Select
				value="high"
				onChange={() => undefined}
				data={[
					{ value: "low", label: "Low" },
					{ value: "high", label: "High" },
				]}
				label="Priority"
			/>,
		)
		const input = view.container.querySelector<HTMLInputElement>("input")
		expect(input?.value).toBe("High")
	})
})
