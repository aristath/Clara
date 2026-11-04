import { describe, expect, it, vi } from "vitest"

vi.mock("$lib/server/chat/media-catalog", () => {
	const record = {
		id: "asset-1",
		storageKey: "asset-1.png",
		filename: "flower.png",
		mimeType: "image/png",
		sizeBytes: 1,
		sha256: "x",
		width: 1,
		height: 1,
		source: "upload",
		createdAt: 1,
		description: "",
		people: [],
		tags: [],
		provenance: null,
	}
	return {
		mediaCatalog: () => ({ get: vi.fn(() => record) }),
		visibleMediaRecord: () => ({ record, owner: "user-1", shared: false }),
	}
})

vi.mock("$lib/server/chat/media-processing", () => ({
	processMedia: vi.fn(() => Promise.resolve("data:image/png;base64,cG5n")),
}))

const { modelSupportsMultimodalInput, toWireMessages } = await import("$lib/server/chat/messages")

describe("chat multimodal conversion", () => {
	it("recognizes qwen multimodal model aliases", () => {
		expect(modelSupportsMultimodalInput("qwen3.8-27b")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen35-35b-a3b-q8")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen3.5-35b-a3b-q8")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen36-35b-a3b-q8")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen3.6-35b-a3b-q8")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen36-27b-q4")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen3.6-27b-q8-nonthink")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen36-14b-q8")).toBe(false)
	})

	it("includes local asset paths for image editing tools", async () => {
		const [msg] = await toWireMessages({
			role: "user",
			content: {
				version: 1,
				parts: [
					{ type: "text", text: "Make it purple" },
					{ type: "image", assetId: "asset-1", filename: "flower.png", mimeType: "image/png" },
				],
			},
		})

		expect(msg.role).toBe("user")
		expect(Array.isArray(msg.content)).toBe(true)
		const parts = msg.content as { type: string; text?: string }[]
		expect(parts[0].text).toContain("local_path=")
		expect(parts[0].text).toContain("edit_image")
		expect(parts[0].text).toContain("flower.png")
		expect(parts.some((part) => part.type === "image_url")).toBe(true)
		expect(msg.content).toContainEqual({ type: "image_url", image_url: { url: "data:image/png;base64,cG5n" } })
	})

	it("adds native image guidance for qwen3.6-27b models", async () => {
		const [msg] = await toWireMessages(
			{
				role: "user",
				content: {
					version: 1,
					parts: [
						{ type: "text", text: "What is in this image?" },
						{ type: "image", assetId: "asset-1", filename: "flower.png", mimeType: "image/png" },
					],
				},
			},
			{ model: "qwen36-27b-q8" },
		)

		expect(Array.isArray(msg.content)).toBe(true)
		const parts = msg.content as { type: string; text?: string }[]
		expect(parts[0].text).toContain("native image input")
		expect(parts.some((part) => part.type === "image_url")).toBe(true)
	})
})
