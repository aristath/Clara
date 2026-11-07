import { expect, it } from "vitest"
import type { MediaGenerationCatalog, MediaGenerationModel } from "@clara/shared"
import {
	defaultGenerationModel,
	generationParameters,
	generationReferenceError,
	generationPayload,
	updateGenerationParameter,
} from "./generation-form"
const image: MediaGenerationModel = {
	id: "image",
	name: "Image",
	kind: "image",
	available: true,
	defaults: { steps: 20, enabled: false, guidance: 0, hidden: "omit" },
	fields: [
		{ key: "steps", label: "Steps", type: "integer" },
		{ key: "enabled", label: "Enabled", type: "boolean" },
		{ key: "guidance", label: "Guidance", type: "number" },
	],
	references: { images: 0, videos: 0, audios: 0, total: 0 },
}
const wan: MediaGenerationModel = {
	...image,
	id: "wan-remix",
	kind: "video",
	references: { images: 0, videos: 0, audios: 0, total: 0, startFrame: true },
}
const refs = { images: ["image-1"], videos: [], audios: [], startFrame: ["image-1"], endFrame: [] }
it("uses available defaults and preserves false/zero parameter defaults without exposing hidden fields", () => {
	const catalog: MediaGenerationCatalog = {
		models: [{ ...image, id: "offline", available: false }, image, wan],
		defaults: { image: "offline", video: "wan-remix" },
		identities: [],
		warnings: [],
	}
	expect(defaultGenerationModel(catalog, "image")?.id).toBe("image")
	expect(defaultGenerationModel(catalog, "video")?.id).toBe("wan-remix")
	expect(generationParameters(image)).toEqual({ steps: 20, enabled: false, guidance: 0 })
})
it("keeps WAN switch-step below steps and removes a cleared parameter", () => {
	const field = { key: "steps", label: "Steps", type: "integer" as const }
	expect(updateGenerationParameter({ steps: 20, switch_step: 15 }, field, 10, "wan-remix")).toEqual({
		steps: 10,
		switch_step: 5,
	})
	expect(updateGenerationParameter({ steps: 20, switch_step: 2 }, field, 10, "other")).toEqual({
		steps: 10,
		switch_step: 2,
	})
	expect(
		updateGenerationParameter({ guidance: 2 }, { key: "guidance", label: "Guidance", type: "number" }, "", "image"),
	).toEqual({})
})
it("checks individual and total reference limits while requiring a starting frame for WAN", () => {
	expect(generationReferenceError("image", image, refs)).toBe(false)
	expect(generationReferenceError("video", wan, { ...refs, startFrame: [] })).toBe(true)
	expect(generationReferenceError("video", wan, refs)).toBe(false)
	const model = { ...wan, references: { images: 2, videos: 1, audios: 1, total: 2 } }
	expect(generationReferenceError("video", model, { ...refs, images: ["one", "two"], videos: ["three"] })).toBe(true)
	expect(generationReferenceError("video", model, { ...refs, images: ["one"], videos: ["two"] })).toBe(false)
})
it("serializes the predecessor's image, framed-video and general-video requests", () => {
	expect(generationPayload("image", image, "image prompt", { guidance: 0 }, ["John"], refs)).toEqual({
		kind: "image",
		model: "image",
		prompt: "image prompt",
		parameters: { guidance: 0 },
		identities: ["John"],
		references: undefined,
	})
	expect(generationPayload("video", wan, "motion", {}, [], { ...refs, endFrame: ["last"] })).toMatchObject({
		references: { startFrame: "image-1", endFrame: "last" },
	})
	const general = { ...wan, id: "general", references: { images: 2, videos: 1, audios: 1, total: 3 } }
	expect(generationPayload("video", general, "motion", {}, [], refs)).toMatchObject({
		references: { images: ["image-1"], videos: [], audios: [] },
	})
})

it("switches between preset combinations and manual adapter experiments", () => {
	expect(
		updateGenerationParameter(
			{ adapters: [{ id: "soft" }], steps: 8 },
			{ key: "presets", label: "Presets", type: "array" },
			[{ id: "cel-anime", strength: 0.6 }],
			"image",
		),
	).toEqual({ presets: [{ id: "cel-anime", strength: 0.6 }], steps: 8 })
	expect(
		updateGenerationParameter(
			{ presets: [{ id: "watercolor" }], steps: 8 },
			{ key: "adapters", label: "Adapters", type: "array" },
			[],
			"image",
		),
	).toEqual({ adapters: [], steps: 8 })
})
