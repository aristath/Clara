import { expect, it } from "vitest"
import { parseRevisionPlan, type RevisionPlan } from "./revision-model"

const plan: RevisionPlan = {
	discard: [],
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

it("accepts literal model formatting controls without reconstructing or dropping any words", () => {
	const original = structuredClone(plan)
	original.memories[0].text = 'First paragraph.\n\nSecond paragraph with "quotes" and {braces}.'
	const encoded = JSON.stringify(original)
	const raw = encoded.replace("First paragraph.\\n\\nSecond", "First paragraph.\u0008\u0008Second")
	expect(parseRevisionPlan(raw)).toEqual(original)
	expect(parseRevisionPlan(encoded.replace("First paragraph.\\n\\nSecond", "First paragraph.\n\nSecond"))).toEqual(
		original,
	)
})

it("accepts a complete proposal with an unused extra field and normalizes to the publication contract", () => {
	const input = structuredClone(plan)
	Object.assign(input.memories[0], { unused: [] })
	expect(parseRevisionPlan(JSON.stringify(input))).toEqual(plan)
})

it("accepts discard-only proposals and rejects missing reasons, duplicate IDs and replacement overlap", () => {
	const dropped = {
		memories: [],
		discard: [{ id: "temporary", reason: "No lasting substance remains." }],
		needs_context: [],
	}
	expect(parseRevisionPlan(JSON.stringify(dropped))).toEqual(dropped)
	expect(() =>
		parseRevisionPlan(JSON.stringify({ ...dropped, discard: [{ id: "temporary", reason: "" }] })),
	).toThrow()
	expect(() =>
		parseRevisionPlan(JSON.stringify({ ...dropped, discard: [...dropped.discard, ...dropped.discard] })),
	).toThrow()
	expect(() =>
		parseRevisionPlan(JSON.stringify({ ...plan, discard: [{ id: "existing", reason: "Discard and replace." }] })),
	).toThrow()
})
