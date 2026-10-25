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
		const selected = settings({ backend: "markdown", mem0: { embeddingModel: "inherited-scope" } })
		expect(memoryStoreFromDraft(memorySettingsDraft(selected), selected)).toBe(selected.memoryStore)
	})
	it("writes only edited fields, without materializing the old defaults", () => {
		const source = settings()
		expect(
			memoryStoreFromDraft(
				{ ...memorySettingsDraft(source), memoryBackend: "markdown", embeddingModel: "new-model" },
				source,
			),
		).toEqual({
			backend: "markdown",
			mem0: { embeddingModel: "new-model" },
		})
	})
	it("preserves existing settings as opaque compatibility data and does not mutate the input", () => {
		const source = settings({
			backend: "markdown",
			mem0: {
				userId: "existing",
				collectionName: "existing-collection",
				embeddingModel: "old",
				embeddingDims: 768,
				vectorStoreProvider: "other",
				vectorStoreConfig: { host: "kept", extra: true },
				infer: true,
				duplicateThreshold: 0.94,
			},
		})
		const before = structuredClone(source)
		const saved = memoryStoreFromDraft({ ...memorySettingsDraft(source), embeddingModel: "new" }, source)
		expect(saved).toEqual({ ...before.memoryStore, mem0: { ...before.memoryStore!.mem0, embeddingModel: "new" } })
		expect(source).toEqual(before)
	})
	it("clears explicit overrides so the server can resolve its environment and defaults", () => {
		const source = settings({
			backend: "markdown",
			mem0: { userId: "user-1", embeddingModel: "old", embeddingDims: 768, embeddingApiKey: "key" },
		})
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
		).toEqual({ backend: "markdown", mem0: {} })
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

it.each(["splitting", "consolidation"] as const)("saves and resets the %s prompt independently", (stage) => {
	const field = `${stage}Prompt` as const
	const draftField = stage === "splitting" ? "memorySplittingPrompt" : "memoryConsolidationPrompt"
	const source = settings({ backend: "markdown", mem0: { embeddingModel: "keep" } })
	const saved = memoryStoreFromDraft({ ...memorySettingsDraft(source), [draftField]: "My instruction." }, source)
	expect(saved).toEqual({ ...source.memoryStore, [field]: "My instruction." })
	const custom = settings(saved)
	for (const reset of [undefined, ""])
		expect(memoryStoreFromDraft({ ...memorySettingsDraft(custom), [draftField]: reset }, custom)).toEqual(
			source.memoryStore,
		)
})
