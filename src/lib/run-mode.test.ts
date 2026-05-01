import { describe, expect, it } from "vitest"
import { normalizeRunMode, runModeInstruction } from "./run-mode"

describe("run modes", () => {
	it("normalizes unknown values to balanced", () => {
		expect(normalizeRunMode("fast")).toBe("fast")
		expect(normalizeRunMode("deep")).toBe("deep")
		expect(normalizeRunMode("balanced")).toBe("balanced")
		expect(normalizeRunMode("slow")).toBe("balanced")
		expect(normalizeRunMode(null)).toBe("balanced")
	})

	it("returns an instruction for each mode", () => {
		expect(runModeInstruction("fast")).toContain("Run mode: fast")
		expect(runModeInstruction("balanced")).toContain("Run mode: balanced")
		expect(runModeInstruction("deep")).toContain("Run mode: deep")
	})
})
