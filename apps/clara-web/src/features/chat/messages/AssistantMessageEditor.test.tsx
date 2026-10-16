// @vitest-environment jsdom
import { textContent, type LocalChatMessage } from "@clara/shared"
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { AssistantMessageEditor } from "./AssistantMessageEditor"

let view: RenderResult
afterEach(() => view?.unmount())

function edit(label: string, text: string) {
	const field = view.container.querySelector<HTMLTextAreaElement>(`[aria-label="${label}"]`)!
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input state
	const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
	act(() => {
		setter.call(field, text)
		field.dispatchEvent(new Event("input", { bubbles: true }))
	})
}
function save() {
	act(() => view.container.querySelector<HTMLButtonElement>("button")!.click())
}

it("edits thinking and responses separately while retaining multipart order and literal code examples", async () => {
	const onSave = vi.fn()
	const message: LocalChatMessage = {
		id: 2,
		role: "assistant",
		content: {
			version: 2,
			parts: [
				{ type: "text", text: "<think>wrong thinking</think>wrong response" },
				{ type: "tool_call", id: "call", name: "read_file", args: "{}" },
				{ type: "tool_result", id: "call", name: "read_file", result: "result" },
				{ type: "text", text: "```html\n<think>literal example</think>\n```" },
				{ type: "text", text: "last response" },
			],
		},
	}
	view = await renderUi(<AssistantMessageEditor message={message} busy={false} onSave={onSave} onCancel={vi.fn()} />)
	expect(view.container.querySelectorAll("textarea")).toHaveLength(4)
	expect(view.container.querySelector<HTMLTextAreaElement>('[aria-label="Edit response 3"]')?.value).toContain(
		"<think>literal example</think>",
	)
	expect(view.container.querySelector<HTMLButtonElement>("button")?.disabled).toBe(true)
	edit("Edit thinking 1", "correct thinking")
	edit("Edit response 2", "correct response")
	edit("Edit response 4", "")
	save()
	expect(onSave).toHaveBeenCalledWith([
		{
			partIndex: 0,
			expectedText: "<think>wrong thinking</think>wrong response",
			text: "<think>correct thinking</think>correct response",
		},
		{ partIndex: 4, expectedText: "last response", text: "" },
	])
	expect(message.content).toEqual({
		version: 2,
		parts: [
			{ type: "text", text: "<think>wrong thinking</think>wrong response" },
			{ type: "tool_call", id: "call", name: "read_file", args: "{}" },
			{ type: "tool_result", id: "call", name: "read_file", result: "result" },
			{ type: "text", text: "```html\n<think>literal example</think>\n```" },
			{ type: "text", text: "last response" },
		],
	})
})

it("preserves unclosed archived thinking when editing an interrupted completed response", async () => {
	const onSave = vi.fn()
	view = await renderUi(
		<AssistantMessageEditor
			message={{ id: 2, role: "assistant", content: textContent("<think>unfinished") }}
			busy={false}
			onSave={onSave}
			onCancel={vi.fn()}
		/>,
	)
	edit("Edit thinking 1", "corrected")
	save()
	expect(onSave).toHaveBeenCalledWith([{ partIndex: 0, expectedText: "<think>unfinished", text: "<think>corrected" }])
})

it("disables fields and actions while saving or running", async () => {
	view = await renderUi(
		<AssistantMessageEditor
			message={{ id: 2, role: "assistant", content: textContent("answer") }}
			busy
			onSave={vi.fn()}
			onCancel={vi.fn()}
		/>,
	)
	expect(view.container.querySelector<HTMLTextAreaElement>("textarea")?.disabled).toBe(true)
	expect([...view.container.querySelectorAll<HTMLButtonElement>("button")].every((button) => button.disabled)).toBe(
		true,
	)
})
