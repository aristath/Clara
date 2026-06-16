// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Badge } from "./Badge"

describe("ui/Badge", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders its content", async () => {
		view = await renderUi(<Badge tone="running">running</Badge>)
		expect(view.container.textContent).toContain("running")
	})
})
