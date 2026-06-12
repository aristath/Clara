import { describe, expect, it } from "vitest"
import { normalizeRunMode } from "@clara/shared"

describe("run modes", () => {
	it("normalizes unknown values to balanced", () => {
		expect(normalizeRunMode("fast")).toBe("fast")
		expect(normalizeRunMode("deep")).toBe("deep")
		expect(normalizeRunMode("balanced")).toBe("balanced")
		expect(normalizeRunMode("slow")).toBe("balanced")
		expect(normalizeRunMode(null)).toBe("balanced")
	})
})
