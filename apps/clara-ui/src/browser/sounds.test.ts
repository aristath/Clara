import { describe, expect, it } from "vitest"
import { parseSoundSequence, validateSoundName } from "./sounds.js"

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
		"oneOf(laugh)",
		"oneOf(laugh,laugh)",
		"oneOf(laugh,)",
		"oneOf(laugh,pause-1s)",
		"oneOf(laugh,../secret)",
		"oneOf(laugh,clean-throat-hard",
	])("rejects malformed sequences: %s", (input) => {
		expect(() => parseSoundSequence(input)).toThrow()
	})
	it.each(["Laugh", "pause-1s", "two words", "a_thing", "-laugh", "laugh-"])(
		"rejects invalid callable names: %s",
		(name) => {
			expect(() => validateSoundName(name)).toThrow()
		},
	)
})
