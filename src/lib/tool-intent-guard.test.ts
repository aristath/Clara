import { describe, expect, it } from "vitest"
import {
	classifyToolIntent,
	defaultToolIntentGuard,
	normalizeToolIntentGuard,
	phrasesFromText,
	phrasesToText,
	toolIntentNotice,
} from "@clara/shared"

describe("tool intent guard", () => {
	it("keeps legacy phrase settings while filling notices and honoring custom wording", () => {
		const guard = normalizeToolIntentGuard({
			enabled: false,
			preTurnPhrases: [],
			postTurnPhrases: ["Doing it now"],
			preTurnNotice: "  ",
			postTurnNotice: "Act via an inline element or tool: {{matches}}",
		})
		expect(guard.enabled).toBe(false)
		expect(guard.preTurnPhrases).toEqual([])
		expect(guard.preTurnNotice).toBe(defaultToolIntentGuard().preTurnNotice)
		expect(toolIntentNotice(guard.postTurnNotice, ["Doing it now"])).toBe(
			"Act via an inline element or tool: Doing it now",
		)
		expect(normalizeToolIntentGuard({ postTurnNotice: 12 }).postTurnNotice).toBe(
			defaultToolIntentGuard().postTurnNotice,
		)
	})
	it("matches configured words and phrases case-insensitively", () => {
		expect(classifyToolIntent("Please check the latest logs", ["check", "deploy"])).toEqual({
			matched: true,
			matches: ["check"],
		})
		expect(classifyToolIntent("I will remember that for later.", ["I will remember"])).toEqual({
			matched: true,
			matches: ["I will remember"],
		})
	})

	it("does not match single-word fragments inside larger words", () => {
		expect(classifyToolIntent("The checklist is long", ["check"])).toEqual({
			matched: false,
			matches: [],
		})
	})

	it("normalizes editable phrase text", () => {
		const phrases = phrasesFromText(" check \n\nI will remember\ncheck\n")
		expect(phrases).toEqual(["check", "I will remember"])
		expect(phrasesToText(phrases)).toBe("check\nI will remember")
	})

	it("keeps explicit empty arrays so the UI can disable one side", () => {
		const guard = normalizeToolIntentGuard({
			enabled: true,
			preTurnPhrases: [],
			postTurnPhrases: [],
		})
		expect(guard.preTurnPhrases).toEqual([])
		expect(guard.postTurnPhrases).toEqual([])
	})

	it("fills missing config with defaults", () => {
		const guard = normalizeToolIntentGuard({})
		expect(guard.preTurnPhrases.length).toBeGreaterThan(0)
		expect(guard.postTurnPhrases.length).toBeGreaterThan(0)
		expect(guard).toEqual(defaultToolIntentGuard())
	})

	it("keeps default assistant phrases conservative", () => {
		const guard = defaultToolIntentGuard()
		expect(classifyToolIntent("I found this in the docs.", guard.postTurnPhrases)).toEqual({
			matched: false,
			matches: [],
		})
		expect(classifyToolIntent("Let me check my wording.", guard.postTurnPhrases)).toEqual({
			matched: false,
			matches: [],
		})
		expect(classifyToolIntent("I'll save this to memory.", guard.postTurnPhrases)).toEqual({
			matched: true,
			matches: ["I'll save"],
		})
	})
})
