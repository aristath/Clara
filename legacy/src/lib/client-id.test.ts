import { describe, expect, it, vi } from "vitest"
import { clientId } from "../../apps/clara-ui/src/browser/index.js"

describe("clientId", () => {
	it("uses crypto.randomUUID when available", () => {
		const uuid = vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000000")
		try {
			expect(clientId("msg")).toBe("msg-00000000-0000-4000-8000-000000000000")
		} finally {
			uuid.mockRestore()
		}
	})

	it("falls back when randomUUID is unavailable", () => {
		const original = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID")
		Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
		try {
			expect(clientId("msg")).toMatch(/^msg-[a-f0-9-]+$/)
		} finally {
			if (original) Object.defineProperty(globalThis.crypto, "randomUUID", original)
		}
	})
})
