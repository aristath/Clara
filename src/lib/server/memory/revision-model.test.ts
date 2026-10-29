import { expect, it } from "vitest"
import { parseRevisionPlan, type RevisionPlan } from "./revision-model"

const plan: RevisionPlan = {
	memories: [
		{
			subject: "Rowan",
			aliases: ["Ro"],
			replaces: ["existing"],
			text: 'I called it "fucking exhilarating", with {braces} and commas, intact.',
			taxonomies: {},
		},
	],
	already_covered: [],
	needs_context: [],
}
it("preserves the exact wording and quoted punctuation of a complete response", () => {
	expect(parseRevisionPlan(JSON.stringify(plan))).toEqual(plan)
})
it("parses already-covered accounts separately from revised accounts", () => {
	const covered: RevisionPlan = { memories: [], already_covered: ["existing"], needs_context: [] }
	expect(parseRevisionPlan(JSON.stringify(covered))).toEqual(covered)
})
it.each([
	JSON.stringify(plan).slice(0, -8),
	'{"memories":[{' + JSON.stringify(plan),
	JSON.stringify(plan).replace('"aliases":["Ro"]', '"aliases":[{"name":"Ro"}]'),
])("rejects incomplete, joined or wrongly typed replies instead of reconstructing memories", (raw) => {
	expect(() => parseRevisionPlan(raw)).toThrow()
})
