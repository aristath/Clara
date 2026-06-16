// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Heading } from "./Heading"

describe("ui/Heading", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders an h2 by default", async () => {
		view = await renderUi(<Heading>Title</Heading>)
		expect(view.container.querySelector("h2")?.textContent).toContain("Title")
	})

	it("maps level to the matching heading element", async () => {
		view = await renderUi(<Heading level={1}>Big</Heading>)
		expect(view.container.querySelector("h1")?.textContent).toContain("Big")
	})
})
