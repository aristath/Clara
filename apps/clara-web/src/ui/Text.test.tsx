// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Text } from "./Text"

describe("ui/Text", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders its children", async () => {
		view = await renderUi(<Text>Hello</Text>)
		expect(view.container.textContent).toContain("Hello")
	})

	it("renders inline as a span when span is set", async () => {
		view = await renderUi(<Text span>inline</Text>)
		expect(view.container.querySelector("span")?.textContent).toContain("inline")
	})
})
