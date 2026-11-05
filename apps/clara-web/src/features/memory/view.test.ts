import { expect, it } from "vitest"
import { memoryDraft, memoryInput, memoryMatchesInput, memoryFilters } from "./view"
it("round-trips title-free memories, literal comma tags and native date/unknown metadata", () => {
	const record = {
		id: "one",
		hash: "v1",
		content: "A complete memory.",
		tags: ["music,live"],
		taxonomies: { memory_type: [{ type: "text" as const, text: "history" }] },
		metadata: {
			memory_type: "history",
			tags: ["music,live"],
			event_time: { date: "2008" },
			unknown: { nested: false },
		},
	}
	const input = memoryInput(memoryDraft(record), true)
	expect(input).toEqual({
		title: "",
		content: record.content,
		tags: record.tags,
		metadata: { event_time: { date: "2008" }, unknown: { nested: false }, memory_type: "history" },
	})
	expect(
		memoryMatchesInput(
			{
				...record,
				metadata: { unknown: { nested: false }, event_time: { date: "2008" }, memory_type: "history" },
			},
			input,
		),
	).toBe(true)
	expect(memoryMatchesInput({ ...record, content: "A concurrent correction." }, input)).toBe(false)
	const draft = memoryDraft(null)
	draft.content = " New memory "
	expect(memoryInput(draft)).toEqual({ content: "New memory", tags: [], metadata: {} })
	draft.metadata = "[]"
	expect(() => memoryInput(draft)).toThrow("JSON object")
})
it("preserves predecessor filter mapping and explicit arbitrary-metadata precedence", () => {
	expect(
		memoryFilters({
			query: " body ",
			category: " history ",
			domain: "personal",
			kind: "lesson",
			tag: " music, family,, ",
			metadataField: "theme",
			metadataValue: " travel ",
		}),
	).toEqual({ memory_type: "history", domain: "personal", kind: "lesson", tag: ["music", "family"], theme: "travel" })
})
