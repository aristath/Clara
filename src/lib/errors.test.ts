import { describe, expect, it } from "vitest"
import { errorCode, errorMessage, errorName, errorStatus, isAbortError } from "../../apps/clara-ui/src/browser/index.js"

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

	it("extracts Node-style error codes without any-typed catches", () => {
		expect(errorCode(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe("ENOENT")
		expect(errorCode({ code: 404 })).toBe("")
		expect(errorCode(null)).toBe("")
	})

	it("extracts HTTP status values", () => {
		expect(errorStatus({ status: 404 })).toBe(404)
		expect(errorStatus({ status: "404" })).toBeNull()
		expect(errorStatus(null)).toBeNull()
	})
})
