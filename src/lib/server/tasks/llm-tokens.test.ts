import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { yieldTokens } from "./llm-tokens"

function chunkStream(chunks: unknown[]) {
	return {
		*[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("yieldTokens", () => {
	it("appends a retry marker when a looped LLM attempt is retried", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(() => {
						call++
						return Promise.resolve(
							call === 1
								? chunkStream([
										{ choices: [{ delta: { content: "prefix " } }] },
										{ choices: [{ delta: { content: "abcabcabc" } }] },
									])
								: chunkStream([{ choices: [{ delta: { content: "Recovered." } }] }]),
						)
					}),
				},
			},
		} as unknown as OpenAI

		const events = []
		for await (const event of yieldTokens("step", client, "model", "prompt", [], {
			loopGuard: { repeats: 3, checkIntervalMs: 0 },
		})) {
			events.push(event)
		}

		const markerIndex = events.findIndex(
			(event) => event.type === "node:token" && event.text.includes("loop detected"),
		)
		expect(markerIndex).toBeGreaterThan(-1)
		expect(events[markerIndex + 1]).toEqual({ type: "node:token", id: "step", text: "Recovered." })
	})
})
