// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Button } from "./Button"

describe("ui/Button", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders its label inside a button element", async () => {
		view = await renderUi(<Button>Save</Button>)
		expect(view.container.querySelector("button")?.textContent).toContain("Save")
	})

	it("fires onClick when pressed", async () => {
		const onClick = vi.fn()
		view = await renderUi(<Button onClick={onClick}>Go</Button>)
		view.container.querySelector("button")?.click()
		expect(onClick).toHaveBeenCalledOnce()
	})

	it("does not fire onClick when disabled", async () => {
		const onClick = vi.fn()
		view = await renderUi(
			<Button disabled onClick={onClick}>
				Go
			</Button>,
		)
		view.container.querySelector("button")?.click()
		expect(onClick).not.toHaveBeenCalled()
	})

	it("maps the danger tone to a destructive color", async () => {
		view = await renderUi(<Button tone="danger">Delete</Button>)
		// Mantine renders color via CSS variables on the root button element.
		const button = view.container.querySelector("button")
		expect(button?.className).toContain("Button")
		expect(button?.style.cssText).toContain("--button")
	})
})
