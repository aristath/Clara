import { afterEach, expect, it, vi } from "vitest"
import { clientId, clientUuid } from "./client-id.js"

afterEach(() => vi.unstubAllGlobals())

it("uses native UUID generation when available and preserves prefixed client IDs", () => {
	const id = "d7bc4b87-b338-49ba-b6ec-191d7a6a62f7"
	vi.stubGlobal("crypto", { randomUUID: () => id })
	expect(clientUuid()).toBe(id)
	expect(clientId("voice")).toBe(`voice-${id}`)
})

it("creates UUID v4 request receipts on HTTP without randomUUID", () => {
	const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto)
	vi.stubGlobal("crypto", { getRandomValues })
	const ids = Array.from({ length: 25 }, () => clientUuid())
	for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
	expect(new Set(ids).size).toBe(ids.length)
	expect(clientId("sfx")).toMatch(/^sfx-[0-9a-f-]{36}$/)
})

it("reports unavailable random generation without changing the existing non-UUID client ID fallback", () => {
	vi.stubGlobal("crypto", undefined)
	expect(() => clientUuid()).toThrow("Random request identifiers are unavailable in this browser.")
	expect(clientId("voice")).toMatch(/^voice-[a-z0-9]+-[a-z0-9]+$/)
})
