import { describe, expect, it } from "vitest"
import { errorMessage, errorName, isAbortError } from "./errors"

describe("error helpers", () => {
	it("extracts useful messages without accepting any-typed catches", () => {
		expect(errorMessage(new Error("boom"))).toBe("boom")
		expect(errorMessage("plain")).toBe("plain")
		expect(errorMessage({ message: "ignored" }, "fallback")).toBe("fallback")
	})

	it("recognizes abort-shaped errors by name", () => {
		expect(errorName(new DOMException("cancelled", "AbortError"))).toBe("AbortError")
		expect(isAbortError(new DOMException("cancelled", "AbortError"))).toBe(true)
		expect(isAbortError(new Error("other"))).toBe(false)
	})
})
