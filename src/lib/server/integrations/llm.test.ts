import { describe, expect, it } from "vitest"
import { addAliasModelContexts } from "./llm"

describe("LLM model contexts", () => {
	it("projects physical model context windows through alias chains", () => {
		expect(
			addAliasModelContexts({ "qwen3.8-27b": 65_536 }, [
				{ alias: "balanced", target: "qwen3.8-27b" },
				{ alias: "default", target: "balanced" },
			]),
		).toEqual({ "qwen3.8-27b": 65_536, balanced: 65_536, default: 65_536 })
	})

	it("ignores broken and cyclic aliases", () => {
		expect(
			addAliasModelContexts({ physical: 8_192 }, [
				{ alias: "a", target: "b" },
				{ alias: "b", target: "a" },
				{ alias: "missing", target: "gone" },
			]),
		).toEqual({ physical: 8_192 })
	})
})
