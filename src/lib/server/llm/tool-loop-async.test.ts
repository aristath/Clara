import { expect, it, vi } from "vitest"
import type OpenAI from "openai"
const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }))
vi.mock("../chat/tool-exposure", () => ({
	createRunToolExposure: () => ({ visibleTools: () => [], dispatch: mocks.dispatch }),
}))
import { streamWithTools } from "./tool-loop"

it("keeps the legacy loop reasoning after accepting background work with progress text", async () => {
	mocks.dispatch.mockResolvedValue({
		ok: true,
		text: "Accepted",
		execution: { mode: "async", jobId: "image-job", status: "accepted" },
	})
	let count = 0
	const create = vi.fn(() =>
		Promise.resolve({
			*[Symbol.asyncIterator]() {
				count++
				if (count === 1)
					yield {
						choices: [
							{
								delta: {
									content: "I'll generate the image, then update the status.",
									tool_calls: [
										{
											index: 0,
											id: "image",
											type: "function",
											function: { name: "generate_image", arguments: "{}" },
										},
									],
								},
							},
						],
					}
				else if (count === 2)
					yield {
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "status",
											type: "function",
											function: { name: "set_status", arguments: "{}" },
										},
									],
								},
							},
						],
					}
				else yield { choices: [{ delta: { content: "Both actions submitted." } }] }
			},
		}),
	)
	const client = { chat: { completions: { create } } } as unknown as OpenAI
	const chunks = []
	for await (const chunk of streamWithTools(client, "model", "Generate an image and update your status", {
		handles: () => [],
		states: () => [],
		ensureConnected: () => Promise.resolve(null),
		release: () => Promise.resolve(),
	}))
		chunks.push(chunk)
	expect(mocks.dispatch.mock.calls.map((call) => call[0] as string)).toEqual(["generate_image", "set_status"])
	expect(create).toHaveBeenCalledTimes(3)
	expect(chunks.at(-1)).toEqual({ kind: "done", result: "Both actions submitted." })
})
