// @vitest-environment jsdom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { TextInput } from "./TextInput"

describe("ui/TextInput", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders its placeholder", async () => {
		view = await renderUi(<TextInput value="" onChange={() => undefined} placeholder="Search chats" />)
		expect(view.container.querySelector('input[placeholder="Search chats"]')).toBeTruthy()
	})

	it("reports the typed value through onChange", async () => {
		const onChange = vi.fn()
		view = await renderUi(<TextInput value="" onChange={onChange} aria-label="Search" />)
		const input = view.container.querySelector("input")
		expect(input).toBeTruthy()
		// React tracks the input value via a hidden setter; call the native setter so the
		// dispatched event carries the new value past React's change-detection.
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native value setter, applied immediately below
		const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set
		act(() => {
			nativeSetter?.call(input, "hello")
			input?.dispatchEvent(new Event("input", { bubbles: true }))
		})
		expect(onChange).toHaveBeenCalledWith("hello")
	})
})
