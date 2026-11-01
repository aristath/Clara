import { describe, it, expect } from "vitest"
import { deepMerge } from "./overlay"

describe("deepMerge", () => {
	it("merges nested objects", () => {
		expect(deepMerge({ a: { b: 1 } }, { a: { c: 2 } })).toEqual({ a: { b: 1, c: 2 } })
	})

	it("merges mcpServers by name", () => {
		const out = deepMerge(
			{ mcpServers: [{ name: "a", command: "x" }] },
			{
				mcpServers: [
					{ name: "a", command: "y" },
					{ name: "b", command: "z" },
				],
			},
		)
		expect(out.mcpServers).toEqual([
			{ name: "a", command: "y" },
			{ name: "b", command: "z" },
		])
	})
})
