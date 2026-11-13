import { expect, it } from "vitest"
import { adjacentTerminal, terminalAfterClose, terminalInputChunks, terminalSize } from "./terminal-view.js"

it("retains every Unicode character when a large paste crosses the wire chunk boundary", () => {
	const input = "a".repeat(8191) + "🐶z" + "字".repeat(20000)
	const chunks = [...terminalInputChunks(input)]
	expect(chunks.join("")).toBe(input)
	expect(chunks.every((chunk) => chunk.length <= 8192 && !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true)
	expect(chunks.every((chunk) => Buffer.byteLength(chunk) < 64 * 1024)).toBe(true)
	expect([...terminalInputChunks("")]).toEqual([])
})

it("keeps tab focus and selection correct when switching or closing adjacent sessions", () => {
	const tabs = [1, 3, 5]
	expect(adjacentTerminal(tabs, 1, "ArrowLeft")).toBe(5)
	expect(adjacentTerminal(tabs, 5, "ArrowRight")).toBe(1)
	expect(adjacentTerminal(tabs, 3, "Home")).toBe(1)
	expect(adjacentTerminal(tabs, 3, "End")).toBe(5)
	expect(adjacentTerminal([], 0, "ArrowRight")).toBeUndefined()
	expect(adjacentTerminal(tabs, 3, "Tab")).toBeUndefined()
	expect(terminalAfterClose(tabs, 3, 1)).toBe(3)
	expect(terminalAfterClose(tabs, 3, 3)).toBe(5)
	expect(terminalAfterClose(tabs, 5, 5)).toBe(3)
	expect(terminalAfterClose([1], 1, 1)).toBe(0)
	expect(terminalSize(100)).toBe(80)
	expect(terminalSize(0)).toBe(20)
	expect(terminalSize(55)).toBe(55)
})
