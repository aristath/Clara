import { describe, expect, it } from "vitest"
import {
	parseSoundSequence,
	validateSoundSequence,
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
		"oneOf(laugh)",
		"oneOf(laugh,laugh)",
		"oneOf(laugh,)",
		"oneOf(laugh,pause-1s)",
		"oneOf(laugh,../secret)",
		"oneOf(laugh,clean-throat-hard",
	])("rejects malformed sequences: %s", (input) => {
		expect(() => parseSoundSequence(input)).toThrow()
	})
	it("validates nested choices without expanding repeated playback", () => {
		const graph: SoundCatalog = { ...catalog, presets: [] }
		let child = "laugh"
		for (let i = 0; i < 30; i++) {
			const name = `part-${i}`
			graph.presets.push({ name, description: "", enabled: true, sequence: `${child} ${child}` })
			child = name
		}
		expect(() => validateSoundSequence(child, graph)).not.toThrow()
		expect(parseSoundSequence("oneOf(laugh,greeting) pause-500ms")[0]).toEqual({
			type: "oneOf",
			names: ["laugh", "greeting"],
		})
	})
	it("validates every alternative, including unchosen disabled, missing and circular branches", () => {
		for (const name of ["chuckle", "missing"]) {
			expect(() => validateSoundSequence(`oneOf(laugh,${name})`, catalog)).toThrow(/unavailable/)
		}
		expect(() => validateSoundSequence("oneOf(laugh,chuckle)", catalog, { includeDisabled: true })).not.toThrow()
		expect(() =>
			validateSoundSequence("loop", {
				...catalog,
				presets: [{ name: "loop", description: "", enabled: true, sequence: "oneOf(laugh,loop)" }],
			}),
		).toThrow("Circular")
	})
	it("rejects unknown and unavailable names before accepting a sequence", () => {
		expect(() => validateSoundSequence("laugh missing", catalog)).toThrow("missing")
		expect(() => validateSoundSequence("chuckle", catalog)).toThrow("unavailable")
		expect(() => validateSoundSequence("chuckle", catalog, { includeDisabled: true })).not.toThrow()
	})
	it("allows private recordings and nested presets inside an available preset, while rejecting direct calls", () => {
		const privateCatalog: SoundCatalog = {
			...catalog,
			presets: [
				{ name: "private-laugh", description: "", enabled: false, sequence: "chuckle" },
				{
					name: "laughter",
					description: "",
					enabled: true,
					sequence: "oneOf(chuckle,private-laugh) pause-1s",
				},
			],
		}
		expect(() => validateSoundSequence("laughter", privateCatalog)).not.toThrow()
		for (const name of ["chuckle", "private-laugh", "oneOf(laugh,private-laugh)"])
			expect(() => validateSoundSequence(`laughter ${name}`, privateCatalog)).toThrow("unavailable")
		privateCatalog.presets[0].sequence = "missing"
		expect(() => validateSoundSequence("laughter", privateCatalog)).toThrow("missing")
		privateCatalog.presets[0].sequence = "laughter"
		expect(() => validateSoundSequence("laughter", privateCatalog)).toThrow("Circular")
	})
	it("rejects circular presets and conflicting names", () => {
		expect(() =>
			validateSoundSequence("loop", {
				...catalog,
				presets: [{ name: "loop", description: "", enabled: true, sequence: "loop" }],
			}),
		).toThrow("Circular")
		expect(() =>
			validateSoundSequence("laugh", {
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
