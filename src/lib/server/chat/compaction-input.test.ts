import { expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { compactStoredConversation } from "./compaction"
import { toWireMessages } from "./messages"
vi.mock("./assets", () => ({
	getAssetDataUrl: () => Promise.resolve("data:image/png;base64,aW1hZ2U="),
	getAssetLocalPath: () => "/tmp/identity.png",
}))
vi.mock("./context-diagnostics", () => ({ recordContextDiagnostic: vi.fn() }))
function model() {
	const create = vi.fn(() =>
		Promise.resolve({
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [{ delta: { content: "Earlier item one was inspected and saved." } }] }
			},
		}),
	)
	return { create, client: { chat: { completions: { create } } } as unknown as OpenAI }
}
it("preserves an earlier multimodal request and delivered steering while compacting completed steps", async () => {
	const original = {
		id: 3,
		kind: "raw" as const,
		role: "user" as const,
		content: {
			version: 1,
			parts: [
				{ type: "text", text: "Catalog these character references" },
				{ type: "image", assetId: "identity", filename: "identity.png", mimeType: "image/png" },
			],
		},
	}
	const wireModel = "qwen3.8-27b"
	const protectedMessages = [
		...(await toWireMessages(original, { model: wireModel })),
		{ role: "user" as const, content: "Continue one by one" },
	]
	const fixture = model()
	const result = await compactStoredConversation(
		fixture.client,
		"fixture",
		[
			{ id: 1, role: "user", content: "Earlier request" },
			{ id: 2, role: "assistant", content: "Earlier answer" },
			original,
			{ id: 4, role: "assistant", content: "Item one was inspected and saved" },
			{ id: 5, role: "user", content: "Continue one by one" },
			{ id: 6, role: "assistant", content: "Item two has just been inspected" },
		],
		undefined,
		{ completedSteps: true, keepRecentTokens: 0, wireModel, protectedMessages },
	)
	expect(result.retainedMessageIds).toEqual([3, 5, 6])
	expect(result.sourceMessageIds).toEqual([1, 2, 4])
	expect(result.wireMessages).toEqual(expect.arrayContaining(protectedMessages))
	expect(JSON.stringify(result.wireMessages)).toContain("Item two has just been inspected")
})
it("does not turn an unchanged recovery notice into a fresh semantic summary", async () => {
	const fixture = model()
	await expect(
		compactStoredConversation(
			fixture.client,
			"fixture",
			[
				{
					id: 10,
					kind: "summary",
					role: "assistant",
					content: "Retrieve prior history with read_chat_messages",
				},
				{ id: 11, role: "user", content: "Continue the catalog" },
				{ id: 12, role: "assistant", content: "The current image is ready to describe" },
			],
			undefined,
			{ completedSteps: true, keepRecentTokens: 0 },
		),
	).rejects.toThrow("No new completed exchanges")
	expect(fixture.create).not.toHaveBeenCalled()
})
