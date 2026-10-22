import { describe, expect, it } from "vitest"
import {
	parseSoundSequence,
	resolveSoundSequence,
	validateSoundName,
	type SoundCatalog,
	type SoundRecording,
} from "./sounds"

function recording(id: string, name: string, enabled = true): SoundRecording {
	return { id, file: `${id}.opus`, folder: "expressions", name, description: "", performer: "v1", enabled }
}
const catalog: SoundCatalog = {
	revision: "test",
	recordings: [
		recording("a", "laugh"),
		recording("b", "laugh"),
		recording("c", "clean-throat-hard"),
		recording("d", "chuckle", false),
	],
	presets: [{ name: "greeting", description: "", enabled: true, sequence: "laugh pause-100ms clean-throat-hard" }],
}

describe("sound sequences", () => {
	it("preserves repeated names, exact pauses and whitespace order", () => {
		expect(parseSoundSequence(" laugh\npause-1s clean-throat-hard pause-500ms laugh pause-1.5s ")).toEqual([
			{ type: "sound", name: "laugh" },
			{ type: "pause", milliseconds: 1000 },
			{ type: "sound", name: "clean-throat-hard" },
			{ type: "pause", milliseconds: 500 },
			{ type: "sound", name: "laugh" },
			{ type: "pause", milliseconds: 1500 },
		])
	})
	it.each([
		"",
		"pause-1s",
		"laugh pause--1s",
		"laugh pause-Infinitys",
		"laugh pause-1",
		"laugh pause-0.1ms",
		"laugh ../file",
		"laugh pause-999999999999999999s",
	])("rejects malformed sequences: %s", (input) => {
		expect(() => parseSoundSequence(input)).toThrow()
	})
	it("resolves nested presets and avoids immediately repeating an alternative take", () => {
		const result = resolveSoundSequence("greeting laugh laugh", catalog, { choose: () => 0 })
		expect(result.map((step) => (step.type === "sound" ? step.recording.id : step.milliseconds))).toEqual([
			"a",
			100,
			"c",
			"b",
			"a",
		])
	})
	it("rejects unknown and unavailable names before returning any plan", () => {
		expect(() => resolveSoundSequence("laugh missing", catalog)).toThrow("missing")
		expect(() => resolveSoundSequence("chuckle", catalog)).toThrow("unavailable")
		expect(resolveSoundSequence("chuckle", catalog, { includeDisabled: true })).toHaveLength(1)
	})
	it("rejects circular presets and conflicting names", () => {
		expect(() =>
			resolveSoundSequence("loop", {
				...catalog,
				presets: [{ name: "loop", description: "", enabled: true, sequence: "loop" }],
			}),
		).toThrow("Circular")
		expect(() =>
			resolveSoundSequence("laugh", {
				...catalog,
				presets: [{ name: "laugh", description: "", enabled: true, sequence: "clean-throat-hard" }],
			}),
		).toThrow("both")
	})
	it.each(["Laugh", "pause-1s", "two words", "a_thing", "-laugh", "laugh-"])(
		"rejects invalid callable names: %s",
		(name) => {
			expect(() => validateSoundName(name)).toThrow()
		},
	)
})
