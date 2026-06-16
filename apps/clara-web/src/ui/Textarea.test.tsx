// @vitest-environment jsdom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { Textarea } from "./Textarea"

describe("ui/Textarea", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("exposes its aria-label and value", async () => {
		view = await renderUi(<Textarea value="hi" onChange={() => undefined} aria-label="Message" />)
		const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
		expect(field?.value).toBe("hi")
	})

	it("reports typed text through onChange", async () => {
		const onChange = vi.fn()
		view = await renderUi(<Textarea value="" onChange={onChange} aria-label="Message" />)
		const field = view.container.querySelector("textarea")
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native value setter, applied immediately below
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(field, "typed")
			field?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		expect(onChange).toHaveBeenCalledWith("typed")
	})
})
