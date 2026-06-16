// @vitest-environment jsdom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { SegmentedControl } from "./SegmentedControl"

const DATA = [
	{ value: "open", label: "Open" },
	{ value: "done", label: "Done" },
]

describe("ui/SegmentedControl", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders its options and reports the chosen value", async () => {
		const onChange = vi.fn()
		view = await renderUi(<SegmentedControl value="open" onChange={onChange} data={DATA} />)
		expect(view.container.textContent).toContain("Open")
		expect(view.container.textContent).toContain("Done")
		const done = [...view.container.querySelectorAll("label")].find((node) => node.textContent?.includes("Done"))
		act(() => {
			done?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		expect(onChange).toHaveBeenCalledWith("done")
	})
})
