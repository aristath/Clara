// @vitest-environment jsdom
import { act, useState } from "react"
import { afterEach, expect, it } from "vitest"
import type { MessagePart } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { MessageProse } from "./MessageProse"

let view: RenderResult | undefined
afterEach(() => {
	view?.unmount()
	view = undefined
})
const action: MessagePart = { type: "tool_call", id: "action", name: "example", args: {} }
const text = (text: string): MessagePart => ({ type: "text", text })
const control = () => <button type="button">Action</button>

it("preserves emphasis, paragraphs and lists across action boundaries without fragment wrappers", async () => {
	view = await renderUi(
		<MessageProse
			streaming={false}
			renderPart={control}
			parts={[
				text("# Heading\n\n**Before "),
				action,
				text(" after** in the same paragraph.\n\n- List before "),
				{ ...action, id: "second" },
				text(" after\n- Another item"),
			]}
		/>,
	)
	expect(view.container.querySelector("h1")?.textContent).toBe("Heading")
	expect(view.container.querySelectorAll("p")).toHaveLength(1)
	expect(view.container.querySelector("p strong button")?.textContent).toBe("Action")
	expect(view.container.querySelector("p strong")?.textContent).toBe("Before Action after")
	expect(view.container.querySelectorAll("li")).toHaveLength(2)
	expect(view.container.querySelector("li button")).toBeTruthy()
	expect(view.container.querySelector(".markdown-segments, .text, [data-clara-part]")).toBeNull()
})

it("preserves Markdown references, authored HTML attributes and inert code examples", async () => {
	view = await renderUi(
		<MessageProse
			streaming={false}
			renderPart={control}
			parts={[
				text('[Link][ref] <span class="authored" style="color:red">text</span> '),
				action,
				text(
					'\n\n```xml\n<example>quoted</example>\n```\n\n<span data-clara-part="forged">inert</span>\n\n[ref]: https://example.com',
				),
			]}
		/>,
	)
	expect(view.container.querySelector("a")?.href).toBe("https://example.com/")
	expect(view.container.querySelector<HTMLElement>(".authored")?.style.color).toBe("red")
	expect(view.container.querySelector("pre code")?.textContent).toBe("<example>quoted</example>\n")
	expect(view.container.querySelectorAll("button")).toHaveLength(1)
	expect(view.container.querySelector('[data-clara-part="forged"]')?.textContent).toBe("inert")
})

it("keeps reasoning in a single block disclosure while public prose has its own authored paragraph", async () => {
	view = await renderUi(
		<MessageProse
			streaming={false}
			renderPart={control}
			parts={[text("<think>**Private** plan</think>Public "), action, text(" answer.")]}
		/>,
	)
	expect(view.container.querySelector<HTMLDetailsElement>("details")?.open).toBe(false)
	expect(view.container.querySelector("details strong")?.textContent).toBe("Private")
	expect(view.container.querySelector(":scope > p")?.textContent).toBe("Public Action answer.")
})

it("retains an inline control's state and DOM node when streaming appends to its paragraph", async () => {
	function Counter() {
		const [count, setCount] = useState(0)
		return (
			<button type="button" onClick={() => setCount(count + 1)}>
				Count {count}
			</button>
		)
	}
	function Streaming() {
		const [tail, setTail] = useState(" after")
		return (
			<>
				<button type="button" className="append" onClick={() => setTail(tail + " more")}>
					Append
				</button>
				<MessageProse streaming renderPart={() => <Counter />} parts={[text("Before "), action, text(tail)]} />
			</>
		)
	}
	view = await renderUi(<Streaming />)
	const button = view.container.querySelector<HTMLButtonElement>("p button")!
	await act(async () => {
		button.click()
		await Promise.resolve()
	})
	await act(async () => {
		view!.container.querySelector<HTMLButtonElement>(".append")!.click()
		await Promise.resolve()
	})
	expect(view.container.querySelector("p button")).toBe(button)
	expect(button.textContent).toBe("Count 1")
	expect(view.container.querySelector("p")?.textContent).toBe("Before Count 1 after more")
})

it("opens local Markdown images with the media viewer, including linked images, while preserving external images", async () => {
	view = await renderUi(
		<MessageProse
			streaming={false}
			renderPart={control}
			parts={[
				text(
					"Before ![local](/api/assets/one) after.\n\n[![linked](/api/media/shared%3Aphoto)](/api/assets/two)\n\n![remote](https://example.com/a.png)",
				),
			]}
		/>,
	)
	expect(
		[...view.container.querySelectorAll(".chat-media-preview")].map((button) => button.getAttribute("aria-label")),
	).toEqual(["Preview local", "Preview linked"])
	expect(view.container.querySelector("a")).toBeNull()
	expect(view.container.querySelector('img[alt="remote"]')?.closest("button")).toBeNull()
	expect(view.container.querySelector("p")?.textContent).toBe("Before  after.")
})

it("shows disputed microphone alternatives together in one expandable disclosure", async () => {
	view = await renderUi(
		<MessageProse
			streaming={false}
			renderPart={control}
			parts={[
				{
					type: "text",
					source: "speech",
					text: "Alternative microphone transcriptions of the same spoken message:\n\nJabra: Meet Eleni.\n\nPlantronics: Meet Elena.",
					transcriptions: [
						{ deviceId: "a", label: "Jabra", text: "Meet Eleni." },
						{ deviceId: "b", label: "Plantronics", text: "Meet Elena." },
					],
				},
			]}
		/>,
	)
	expect(view.container.querySelectorAll("details")).toHaveLength(1)
	expect(view.container.querySelector("summary")?.textContent).toBe("Microphone alternatives")
	expect(view.container.querySelector("details")?.textContent).toContain("Jabra: Meet Eleni.")
	expect(view.container.querySelector("details")?.textContent).toContain("Plantronics: Meet Elena.")
	expect(view.container.textContent).not.toContain(
		"Alternative microphone transcriptions of the same spoken message:",
	)
})
