import { describe, expect, it } from "vitest"
import type { Settings } from "@clara/shared"
import { memorySettingsDraft, memoryStoreFromDraft } from "./MemorySettings"

const settings = (memoryStore?: Settings["memoryStore"]): Settings => ({
	llmBaseUrl: "",
	llmApiKey: "",
	defaultModel: "",
	mcpServers: [],
	contextSize: 0,
	workspace: "",
	memoryStore,
})

describe("Markdown memory settings serialization", () => {
	it("leaves unset and inherited settings absent when saving unrelated settings", () => {
		const source = settings()
		const draft = memorySettingsDraft(source)
		expect(draft.memoryScope).toBe("")
		expect(draft.embeddingDimensions).toBe("")
		expect(memoryStoreFromDraft(draft, source)).toBeUndefined()
		const selected = settings({ embeddingModel: "inherited-scope" })
		expect(memoryStoreFromDraft(memorySettingsDraft(selected), selected)).toBe(selected.memoryStore)
	})
	it("writes only edited fields, without materializing the old defaults", () => {
		const source = settings()
		expect(memoryStoreFromDraft({ ...memorySettingsDraft(source), embeddingModel: "new-model" }, source)).toEqual({
			embeddingModel: "new-model",
		})
	})
	it("preserves unedited scope and embedding settings and does not mutate the input", () => {
		const source = settings({
			userId: "existing",
			collectionName: "existing-collection",
			embeddingModel: "old",
			embeddingDims: 768,

			duplicateThreshold: 0.94,
		})
		const before = structuredClone(source)
		const saved = memoryStoreFromDraft({ ...memorySettingsDraft(source), embeddingModel: "new" }, source)
		expect(saved).toEqual({ ...before.memoryStore, embeddingModel: "new" })
		expect(source).toEqual(before)
	})
	it("clears explicit overrides so the server can resolve its defaults", () => {
		const source = settings({ userId: "user-1", embeddingModel: "old", embeddingDims: 768, embeddingApiKey: "key" })
		expect(
			memoryStoreFromDraft(
				{
					...memorySettingsDraft(source),
					memoryScope: "",
					embeddingModel: "",
					embeddingDimensions: "",
					embeddingApiKey: "",
				},
				source,
			),
		).toEqual({})
	})
	it.each(["1.5", "0", "-1", "NaN", "Infinity", "9007199254740992"])(
		"rejects invalid embedding dimensions %s",
		(value) => {
			const source = settings()
			expect(() =>
				memoryStoreFromDraft({ ...memorySettingsDraft(source), embeddingDimensions: value }, source),
			).toThrow("positive integer")
		},
	)
	it.each(["../user-1", "Some User", "-user-1", "user-1-"])("rejects scope %s before saving", (value) => {
		const source = settings()
		expect(() => memoryStoreFromDraft({ ...memorySettingsDraft(source), memoryScope: value }, source)).toThrow(
			"canonical user ID",
		)
	})
	it("rejects path traversal in the collection before saving", () => {
		const source = settings()
		expect(() =>
			memoryStoreFromDraft({ ...memorySettingsDraft(source), memoryCollection: "../private" }, source),
		).toThrow("collection name")
	})
})

it.each(["revision", "review"] as const)("saves and resets the %s prompt independently", (stage) => {
	const field = `${stage}Prompt` as const
	const draftField = stage === "revision" ? "memoryRevisionPrompt" : "memoryReviewPrompt"
	const source = settings({ embeddingModel: "keep" })
	const saved = memoryStoreFromDraft({ ...memorySettingsDraft(source), [draftField]: "My instruction." }, source)
	expect(saved).toEqual({ ...source.memoryStore, [field]: "My instruction." })
	const custom = settings(saved)
	for (const reset of [undefined, ""])
		expect(memoryStoreFromDraft({ ...memorySettingsDraft(custom), [draftField]: reset }, custom)).toEqual(
			source.memoryStore,
		)
})

it("round-trips a selected embedding model and dimensions through Settings", () => {
	const source = settings({ userId: "user-1", embeddingModel: "BAAI/bge-m3", embeddingDims: 1024 })
	const saved = memoryStoreFromDraft(
		{ ...memorySettingsDraft(source), embeddingModel: "another-model", embeddingDimensions: "384" },
		source,
	)
	expect(saved).toEqual({ userId: "user-1", embeddingModel: "another-model", embeddingDims: 384 })
	expect(memorySettingsDraft(settings(saved))).toMatchObject({
		embeddingModel: "another-model",
		embeddingDimensions: "384",
		memoryScope: "user-1",
	})
})
