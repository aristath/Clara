import { describe, expect, it } from "vitest"
import { parseLegacySecuritiesMemory } from "./securities-metadata"

describe("legacy securities memory metadata parser", () => {
	it("moves symbol and kind metadata out of thesis memory content", () => {
		const parsed = parseLegacySecuritiesMemory(
			"2026-05-06 | SMSN.EU | thesis | Samsung faces opposing structural forces. (source: https://example.com/samsung)",
		)

		expect(parsed).toEqual({
			content: "Samsung faces opposing structural forces.",
			tags: ["securities", "SMSN.EU", "thesis"],
			metadata: {
				domain: "securities",
				primary_sector: "securities",
				as_of: "2026-05-06",
				symbol: "SMSN.EU",
				kind: "thesis",
				sourceUrl: "https://example.com/samsung",
			},
		})
	})

	it("moves macro theme and affected symbols into metadata", () => {
		const parsed = parseLegacySecuritiesMemory(
			"2026-05-06 | macro | AI memory cycle | HBM demand is accelerating | affected: [\"SMSN.EU\", \"MU.US\"]",
		)

		expect(parsed).toEqual({
			content: "HBM demand is accelerating",
			tags: ["securities", "macro", "AI memory cycle"],
			metadata: {
				domain: "securities",
				primary_sector: "securities",
				as_of: "2026-05-06",
				kind: "macro",
				theme: "AI memory cycle",
				affected_symbols: ["SMSN.EU", "MU.US"],
			},
		})
	})

	it("ignores non-legacy memory text", () => {
		expect(parseLegacySecuritiesMemory("Samsung faces opposing structural forces.")).toBeNull()
		expect(parseLegacySecuritiesMemory("2026-05-06 | SMSN.EU | thesis")).toBeNull()
	})
})
