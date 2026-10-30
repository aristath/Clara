import { expect, it } from "vitest"
import { parseRevisionPlan, type RevisionPlan } from "./revision-model"

const plan: RevisionPlan = {
	memories: [
		{
			title: "Rowan’s exhilarating experience",
			subject: "Rowan",
			aliases: ["Ro"],
			replaces: ["existing"],
			text: 'I called it "fucking exhilarating", with {braces} and commas, intact.',
			taxonomies: { memory_type: [{ type: "text", text: "event" }], topics: [{ type: "text", text: "Rowan" }] },
		},
	],
	needs_context: [],
}
it("preserves the exact wording and quoted punctuation of a complete response", () => {
	expect(parseRevisionPlan(JSON.stringify(plan))).toEqual(plan)
})
it.each([undefined, "", "   ", "A title\nwith two lines"])("rejects an absent or invalid title (%s)", (title) => {
	const invalid = structuredClone(plan)
	Object.assign(invalid.memories[0], { title })
	expect(() => parseRevisionPlan(JSON.stringify(invalid))).toThrow(/title/)
})
it.each(["memory_type", "topics"])("requires nonempty text labels for %s", (name) => {
	for (const values of [undefined, [], [{ type: "text", text: " " }], [{ type: "number", number: 1 }]]) {
		const invalid = structuredClone(plan)
		Object.assign(invalid.memories[0].taxonomies, { [name]: values })
		expect(() => parseRevisionPlan(JSON.stringify(invalid))).toThrow()
	}
})
it.each([
	JSON.stringify(plan).slice(0, -8),
	'{"memories":[{' + JSON.stringify(plan),
	JSON.stringify(plan).replace('"aliases":["Ro"]', '"aliases":[{"name":"Ro"}]'),
])("rejects incomplete, joined or wrongly typed replies instead of reconstructing memories", (raw) => {
	expect(() => parseRevisionPlan(raw)).toThrow()
})
