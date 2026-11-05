import { expect, it } from "vitest"
import type { SoundCatalog } from "@clara/shared"
import { soundCatalogMatchesInput } from "./sounds"
it("recognizes a published catalog after a lost reply without confusing changed takes or sequences", () => {
	const input: SoundCatalog = {
		revision: "before",
		recordings: [
			{
				id: "one",
				file: "one.opus",
				folder: "",
				name: " sigh ",
				description: " Quiet ",
				performer: " Voice ",
				enabled: false,
			},
		],
		presets: [{ name: "calm", description: "", sequence: " sigh pause-1s ", enabled: true }],
	}
	const canonical: SoundCatalog = {
		revision: "after",
		recordings: [{ ...input.recordings[0], name: "sigh", description: "Quiet", performer: "Voice" }],
		presets: [{ ...input.presets[0], sequence: "sigh pause-1s", loop: false }],
	}
	expect(soundCatalogMatchesInput(canonical, input)).toBe(true)
	expect(
		soundCatalogMatchesInput({ ...canonical, recordings: [{ ...canonical.recordings[0], enabled: true }] }, input),
	).toBe(false)
	expect(
		soundCatalogMatchesInput(
			{ ...canonical, presets: [{ ...canonical.presets[0], sequence: "pause-1s sigh" }] },
			input,
		),
	).toBe(false)
	expect(soundCatalogMatchesInput({ ...canonical, recordings: [] }, input)).toBe(false)
})
