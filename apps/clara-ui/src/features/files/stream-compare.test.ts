import { expect, it } from "vitest"
import { sameBytes } from "./stream-compare.js"
const stream = (chunks: string[]) =>
	new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
			controller.close()
		},
	})
it("compares complete bytes across unequal and empty chunk boundaries", async () => {
	expect(await sameBytes(stream(["", "one 🍝", " two"]), stream(["one ", "🍝 two", ""]))).toBe(true)
	expect(await sameBytes(stream([]), stream([]))).toBe(true)
	expect(await sameBytes(stream(["one"]), stream(["one more"]))).toBe(false)
	expect(await sameBytes(stream(["one more"]), stream(["one"]))).toBe(false)
	expect(await sameBytes(stream(["one"]), stream(["two"]))).toBe(false)
	expect(await sameBytes(stream(["one"]), null)).toBe(false)
})
it("cancels and releases owned readers when comparison fails", async () => {
	let cancelled = 0
	const source = (value: string) =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(value))
			},
			cancel() {
				cancelled++
			},
		})
	const left = source("one"),
		right = source("two")
	expect(await sameBytes(left, right)).toBe(false)
	expect(cancelled).toBe(2)
	expect(left.locked || right.locked).toBe(false)
})
it("never interprets a broken stream as a match", async () => {
	const broken = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.error(new Error("interrupted"))
		},
	})
	await expect(sameBytes(broken, stream(["x"]))).rejects.toThrow("interrupted")
	expect(broken.locked).toBe(false)
})
