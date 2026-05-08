import { describe, expect, it } from "vitest"
import { scratchpadTools } from "./scratchpad"

function tool(name: string) {
	const found = scratchpadTools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

describe("scratchpad tools", () => {
	it("rejects non-string paths before touching the scratchpad", async () => {
		await expect(tool("scratchpad_read").execute({ path: { bad: true } })).rejects.toThrow(/path must be a string/)
	})

	it("rejects malformed queue completion claims instead of dropping them", async () => {
		await expect(tool("scratchpad_queue_complete").execute({
			path: "tasks/demo/queue.jsonl",
			status: "done",
			claims: [{ claim_id: "claim-without-id" }],
		})).rejects.toThrow(/claims\[0\]\.id/)
	})
})
