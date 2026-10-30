import { expect, it } from "vitest"
import { ReasoningBuffer } from "./reasoning-buffer"

it("withholds thinking until its closing tag, including tags split into single characters", () => {
	const buffer = new ReasoningBuffer()
	expect(buffer.push("Visible ")).toBe("Visible ")
	for (const character of "<ThInK>private thought</ThInK") expect(buffer.push(character)).toBe("")
	expect(buffer.push(">More text")).toBe("<ThInK>private thought</ThInK>More text")
	expect(buffer.finish()).toBe("")
})

it.each([
	"`<think>literal` outside",
	"``<think>literal`` outside",
	"```xml\n<think>literal\n```\nOutside",
	"~~~xml\n<think>literal\n~~~\nOutside",
	"\\<think>escaped",
	"<thinking>ordinary markup",
	"Normal words and <thi",
	"<think>successful but unclosed thought",
	"<think>",
	"Before <think>one</think> after <think>two</think> done",
])("preserves successful text and Markdown examples at all chunk sizes: %s", (text) => {
	for (let size = 1; size <= text.length; size++) {
		const buffer = new ReasoningBuffer()
		let output = ""
		for (let index = 0; index < text.length; index += size) output += buffer.push(text.slice(index, index + size))
		expect(output + buffer.finish()).toBe(text)
	}
})

it("streams code examples immediately instead of holding them as unfinished thoughts", () => {
	const buffer = new ReasoningBuffer()
	expect(buffer.push("Use `<think>literal")).toBe("Use `<think>literal")
	expect(buffer.push("` then ")).toBe("` then ")
	expect(buffer.push("<think>real thinking")).toBe("")
	expect(buffer.push("</think>")).toBe("<think>real thinking</think>")
})
