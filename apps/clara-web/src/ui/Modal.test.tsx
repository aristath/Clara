// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Modal } from "./Modal"

describe("ui/Modal", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("hides its content when closed", async () => {
		view = await renderUi(
			<Modal opened={false} onClose={() => undefined} title="Rename">
				<span>modal body</span>
			</Modal>,
		)
		expect(document.body.textContent).not.toContain("modal body")
	})

	it("shows its content and title when open", async () => {
		view = await renderUi(
			<Modal opened onClose={() => undefined} title="Rename session">
				<span>modal body</span>
			</Modal>,
		)
		expect(document.body.textContent).toContain("modal body")
		expect(document.body.textContent).toContain("Rename session")
	})
})
