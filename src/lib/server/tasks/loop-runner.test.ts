import { describe, expect, it } from "vitest"
import { runParallelLoop } from "./loop-runner"

describe("runParallelLoop", () => {
	it("stops scheduling new iterations after an emitted step error", async () => {
		const started: number[] = []
		async function* runItem(_item: string, index: number) {
			started.push(index)
			if (index === 0) await new Promise((resolve) => setTimeout(resolve, 10))
			if (index === 1) {
				yield { type: "node:error" as const, id: "read", label: "Read", error: "failed" }
				return "failed"
			}
			yield { type: "node:complete" as const, id: "read", label: "Read", output: `ok-${index}` }
			return `ok-${index}`
		}

		const events = []
		for await (const event of runParallelLoop(["a", "b", "c", "d"], 2, runItem)) {
			events.push(event)
		}

		expect(events).toContainEqual({ type: "node:error", id: "read", label: "Read", error: "failed" })
		expect(started).toEqual([0, 1])
	})
})
