import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { streamWithTools } from "./tool-loop"

function chunkStream(chunks: unknown[]) {
	return {
		async *[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("streamWithTools", () => {
	it("stops runaway tool loops", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						return chunkStream([
							{
								choices: [{
									delta: {
										tool_calls: [{
											index: 0,
											id: `call-${call}`,
											function: { name: "missing_tool", arguments: "{}" },
										}],
									},
								}],
							},
						])
					}),
				},
			},
		} as unknown as OpenAI

		await expect(async () => {
			for await (const _chunk of streamWithTools(client, "model", "Use tools forever", [], { maxToolRounds: 2 })) {
				// Drain the generator.
			}
		}).rejects.toThrow("LLM tool loop exceeded 2 rounds")
		expect(client.chat.completions.create).toHaveBeenCalledTimes(3)
	})

	it("allows final answers after tool use within the round limit", async () => {
		let call = 0
		const client = {
			chat: {
				completions: {
					create: vi.fn(async () => {
						call++
						if (call === 1) {
							return chunkStream([
								{
									choices: [{
										delta: {
											tool_calls: [{
												index: 0,
												id: "call-1",
												function: { name: "missing_tool", arguments: "{}" },
											}],
										},
									}],
								},
							])
						}
						return chunkStream([{ choices: [{ delta: { content: "Done." } }] }])
					}),
				},
			},
		} as unknown as OpenAI

		const chunks = []
		for await (const chunk of streamWithTools(client, "model", "Use one tool", [], { maxToolRounds: 2 })) {
			chunks.push(chunk)
		}

		expect(chunks.at(-1)).toEqual({ kind: "done", result: "Done." })
		expect(client.chat.completions.create).toHaveBeenCalledTimes(2)
	})
})
