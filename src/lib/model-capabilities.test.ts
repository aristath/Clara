import { describe, expect, it } from "vitest"
import { modelCapabilitiesFor, modelSupportsMultimodalInput, normalizeModelName } from "@clara/shared"

describe("model capabilities", () => {
	it("normalizes dotted local model aliases", () => {
		expect(normalizeModelName("Qwen3.6-27B-Q4")).toBe("qwen36-27b-q4")
	})

	it("recognizes configured local multimodal models", () => {
		expect(modelSupportsMultimodalInput("qwen3.8-27b")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen3.5-35b-a3b-q8")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen36-35b-a3b-q8")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen36-27b-q4")).toBe(true)
		expect(modelSupportsMultimodalInput("qwen36-14b-q8")).toBe(false)
	})

	it("marks nonthink aliases as non-reasoning", () => {
		expect(modelCapabilitiesFor("qwen36-27b-q4-nonthink").reasoning).toBe(false)
	})
})
