import { describe, it, expect } from "vitest"
import { ToolCallAccumulator } from "./tool-call-accumulator"

describe("ToolCallAccumulator", () => {
	it("appends a name streamed across multiple deltas", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 0, id: "c1", function: { name: "search_" } })
		acc.add({ index: 0, function: { name: "memories" } })
		acc.add({ index: 0, function: { arguments: '{"q":1}' } })
		const calls = acc.result()
		expect(calls).toHaveLength(1)
		expect(calls[0].name).toBe("search_memories")
	})

	it("concatenates argument fragments in order", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 0, id: "c1", function: { name: "f", arguments: '{"ci' } })
		acc.add({ index: 0, function: { arguments: 'ty":"Cori' } })
		acc.add({ index: 0, function: { arguments: 'nth"}' } })
		expect(JSON.parse(acc.result()[0].arguments)).toEqual({ city: "Corinth" })
	})

	it("keeps multiple calls ordered by index, even when deltas arrive out of order", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 1, id: "b", function: { name: "second", arguments: "{}" } })
		acc.add({ index: 0, id: "a", function: { name: "first", arguments: "{}" } })
		expect(acc.result().map((c) => c.name)).toEqual(["first", "second"])
	})

	it("routes index-less fragments to the current call (backends that send index once)", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 0, id: "c1", function: { name: "f" } })
		acc.add({ function: { arguments: '{"a":1}' } })
		expect(JSON.parse(acc.result()[0].arguments)).toEqual({ a: 1 })
	})

	it("drops a partial entry that never received a name instead of yielding undefined", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 0, function: { arguments: "{}" } })
		expect(acc.result()).toHaveLength(0)
	})

	it("defaults empty arguments to {} so downstream JSON.parse cannot throw", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 0, id: "c1", function: { name: "noArgs" } })
		expect(acc.result()[0].arguments).toBe("{}")
	})

	it("takes the id from the first delta that carries one", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 0, id: "the-id", function: { name: "f", arguments: "{}" } })
		expect(acc.result()[0].id).toBe("the-id")
	})

	it("synthesizes an id when the backend never sends one", () => {
		const acc = new ToolCallAccumulator()
		acc.add({ index: 0, function: { name: "f", arguments: "{}" } })
		expect(acc.result()[0].id).toBeTruthy()
	})
})
