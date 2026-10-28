// @vitest-environment jsdom
import { act, useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { EmojiTextarea } from "./EmojiTextarea"

let view: RenderResult
const send = vi.fn()

async function setup() {
	function Probe() {
		const [value, setValue] = useState("")
		return (
			<EmojiTextarea
				aria-label="Message"
				value={value}
				onChange={setValue}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) send(value)
				}}
			/>
		)
	}
	view = await renderUi(<Probe />)
	const input = view.container.querySelector("textarea")!
	act(() => input.focus())
	return input
}

function type(input: HTMLTextAreaElement, value: string, caret = value.length, end = caret) {
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value)
		input.setSelectionRange(caret, end)
		input.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

function key(input: HTMLTextAreaElement, value: string, options: KeyboardEventInit = {}) {
	act(() => {
		input.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...options }))
	})
}

afterEach(() => {
	view?.unmount()
	send.mockClear()
})

it("suggests GitHub names, navigates with arrows and inserts without sending", async () => {
	const input = await setup()
	type(input, "That was :facep")
	const options = [...view.container.querySelectorAll<HTMLButtonElement>('[role="option"]')]
	expect(options[0].textContent).toContain(":facepalm:")
	expect(input.getAttribute("aria-expanded")).toBe("true")
	key(input, "ArrowDown")
	expect(options[1].getAttribute("aria-selected")).toBe("true")
	key(input, "ArrowUp")
	key(input, "Enter")
	expect(input.value).toBe("That was 🤦")
	expect(input.selectionStart).toBe(input.value.length)
	expect(view.container.querySelector('[role="listbox"]')).toBeNull()
	expect(send).not.toHaveBeenCalled()
	key(input, "Enter")
	expect(send).toHaveBeenCalledWith("That was 🤦")
})

it("replaces a token in the middle and preserves text after the caret", async () => {
	const input = await setup()
	type(input, "Before :facepalm: after", "Before :facep".length)
	key(input, "Tab")
	expect(input.value).toBe("Before 🤦 after")
	expect(input.selectionStart).toBe("Before 🤦".length)
	expect(document.activeElement).toBe(input)
	expect(send).not.toHaveBeenCalled()
})

it("supports pointer selection and searches aliases such as +1", async () => {
	const input = await setup()
	type(input, ":+1")
	const option = view.container.querySelector<HTMLButtonElement>('[role="option"]')!
	expect(option.textContent).toContain(":+1:")
	act(() => option.click())
	expect(input.value).toBe("👍")
	expect(send).not.toHaveBeenCalled()
})

it("dismisses without changing the draft and opens again when typing continues", async () => {
	const input = await setup()
	type(input, ":face")
	key(input, "Escape")
	expect(input.value).toBe(":face")
	expect(view.container.querySelector('[role="listbox"]')).toBeNull()
	type(input, ":facep")
	expect(view.container.querySelector('[role="listbox"]')).not.toBeNull()
	act(() => input.blur())
	expect(view.container.querySelector('[role="listbox"]')).toBeNull()
})

it("leaves URLs, times, selections and unknown names alone", async () => {
	const input = await setup()
	for (const value of ["https://example.test:facep", "12:30", ":not_a_known_emoji_name"]) {
		type(input, value)
		expect(view.container.querySelector('[role="listbox"]')).toBeNull()
	}
	type(input, ":facep", 1, 6)
	expect(view.container.querySelector('[role="listbox"]')).toBeNull()
})

it("does not intercept shifted Enter or an IME confirmation", async () => {
	const input = await setup()
	type(input, ":facep")
	key(input, "Enter", { shiftKey: true })
	key(input, "Enter", { isComposing: true })
	expect(input.value).toBe(":facep")
	expect(send).not.toHaveBeenCalled()
})
