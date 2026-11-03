import { expect, it, vi } from "vitest"
import type OpenAI from "openai"
const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }))
vi.mock("../chat/tool-exposure", () => ({
	createRunToolExposure: () => ({ visibleTools: () => [], dispatch: mocks.dispatch }),
}))
import { streamWithTools, type ToolLoopChunk } from "./tool-loop"

it("waits for each tool result before making the next model request", async () => {
	let finishImage!: (result: { ok: boolean; text: string }) => void
	mocks.dispatch
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishImage = resolve
				}),
		)
		.mockResolvedValueOnce({ ok: true, text: "Presence saved." })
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
									content: "I'll generate the image, then save my presence.",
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
											function: { name: "presence_write", arguments: "{}" },
										},
									],
								},
							},
						],
					}
				else yield { choices: [{ delta: { content: "Both actions completed." } }] }
			},
		}),
	)
	const client = { chat: { completions: { create } } } as unknown as OpenAI
	const chunks: ToolLoopChunk[] = []
	const completion = (async () => {
		for await (const chunk of streamWithTools(client, "model", "Generate an image and save your presence", {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		}))
			chunks.push(chunk)
	})()
	await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledOnce())
	expect(create).toHaveBeenCalledOnce()
	finishImage({ ok: true, text: "Saved image: exact-image-id" })
	await completion
	expect(mocks.dispatch.mock.calls.map((call) => call[0] as string)).toEqual(["generate_image", "presence_write"])
	expect(create).toHaveBeenCalledTimes(3)
	expect(chunks.at(-1)).toEqual({ kind: "done", result: "Both actions completed." })
})
