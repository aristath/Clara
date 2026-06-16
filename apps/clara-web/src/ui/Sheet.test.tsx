// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Sheet } from "./Sheet"

describe("ui/Sheet", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("hides its content when closed", async () => {
		view = await renderUi(
			<Sheet opened={false} onClose={() => undefined}>
				<span>panel body</span>
			</Sheet>,
		)
		expect(document.body.textContent).not.toContain("panel body")
	})

	it("renders its content into a portal when opened", async () => {
		view = await renderUi(
			<Sheet opened onClose={() => undefined} title="Navigation">
				<span>panel body</span>
			</Sheet>,
		)
		expect(document.body.textContent).toContain("panel body")
		expect(document.body.textContent).toContain("Navigation")
	})
})
