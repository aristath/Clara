import { describe, expect, it } from "vitest"
import {
	modelCapabilitiesFor,
	modelSupportsMultimodalInput,
	normalizeModelName,
	recommendModel,
	recommendedModels,
} from "@clara/shared"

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

	it("recommends models by run mode and vision need", () => {
		const models = [
			"qwen35-2b-udq8kxl-nonthink",
			"qwen3-coder-30b-a3b-1m-q8kxl",
			"qwen36-35b-a3b-q8",
			"qwen36-27b-q4",
		]
		expect(recommendModel(models, "fast")).toBe("qwen35-2b-udq8kxl-nonthink")
		expect(recommendModel(models, "deep")).toBe("qwen3-coder-30b-a3b-1m-q8kxl")
		expect(recommendModel(models, "deep", true)).toBe("qwen36-35b-a3b-q8")
		expect(recommendModel(["qwen36-14b-q8-nonthink"], "balanced", true)).toBeNull()
		expect(recommendedModels(models).balanced.vision).toBe("qwen36-35b-a3b-q8")
	})
})
