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
		"oneOf(laugh)",
		"oneOf(laugh,laugh)",
		"oneOf(laugh,)",
		"oneOf(laugh,pause-1s)",
		"oneOf(laugh,../secret)",
		"oneOf(laugh,clean-throat-hard",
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
	it("parses choices as a single ordered step and selects exactly one branch on each resolution", () => {
		const sequence = "oneOf(laugh,greeting) pause-500ms clean-throat-hard"
		expect(parseSoundSequence(sequence)[0]).toEqual({ type: "oneOf", names: ["laugh", "greeting"] })
		for (const branch of [0, 1]) {
			const result = resolveSoundSequence(sequence, catalog, {
				choose: (_count, name) => (name.startsWith("oneOf(") ? branch : 0),
			})
			expect(result.map((step) => (step.type === "sound" ? step.name : step.milliseconds))).toEqual(
				branch === 0
					? ["laugh", 500, "clean-throat-hard"]
					: ["laugh", 100, "clean-throat-hard", 500, "clean-throat-hard"],
			)
		}
	})
	it("draws separately for each choice step, including a choice inside a chosen preset", () => {
		let draws = 0
		const result = resolveSoundSequence(
			"oneOf(laugh,greeting) oneOf(laugh,greeting)",
			{
				...catalog,
				presets: [
					{ name: "greeting", description: "", enabled: true, sequence: "oneOf(laugh,clean-throat-hard)" },
				],
			},
			{ choose: (_count, name) => (name.startsWith("oneOf(") ? (draws++ === 0 ? 0 : 1) : 0) },
		)
		expect(result.map((step) => (step.type === "sound" ? step.name : "pause"))).toEqual([
			"laugh",
			"clean-throat-hard",
		])
		expect(draws).toBe(3)
	})
	it("validates every alternative, including unchosen disabled, missing and circular branches", () => {
		for (const name of ["chuckle", "missing"]) {
			expect(() => resolveSoundSequence(`oneOf(laugh,${name})`, catalog, { choose: () => 0 })).toThrow(
				/unavailable/,
			)
		}
		expect(resolveSoundSequence("oneOf(laugh,chuckle)", catalog, { includeDisabled: true })).toHaveLength(1)
		expect(() =>
			resolveSoundSequence(
				"loop",
				{
					...catalog,
					presets: [{ name: "loop", description: "", enabled: true, sequence: "oneOf(laugh,loop)" }],
				},
				{ choose: () => 0 },
			),
		).toThrow("Circular")
		expect(() => resolveSoundSequence("oneOf(laugh,greeting)", catalog, { choose: () => 2 })).toThrow(
			"Invalid sound selection",
		)
	})
	it("rejects unknown and unavailable names before returning any plan", () => {
		expect(() => resolveSoundSequence("laugh missing", catalog)).toThrow("missing")
		expect(() => resolveSoundSequence("chuckle", catalog)).toThrow("unavailable")
		expect(resolveSoundSequence("chuckle", catalog, { includeDisabled: true })).toHaveLength(1)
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
		for (const branch of [0, 1]) {
			expect(
				resolveSoundSequence("laughter", privateCatalog, {
					choose: (_count, name) => (name.startsWith("oneOf(") ? branch : 0),
				}),
			).toEqual([
				{ type: "sound", name: "chuckle", recording: catalog.recordings[3] },
				{ type: "pause", milliseconds: 1000 },
			])
		}
		for (const name of ["chuckle", "private-laugh", "oneOf(laugh,private-laugh)"])
			expect(() => resolveSoundSequence(`laughter ${name}`, privateCatalog)).toThrow("unavailable")
		privateCatalog.presets[0].sequence = "missing"
		expect(() => resolveSoundSequence("laughter", privateCatalog)).toThrow("missing")
		privateCatalog.presets[0].sequence = "laughter"
		expect(() => resolveSoundSequence("laughter", privateCatalog)).toThrow("Circular")
	})
	it("keeps private alternative takes out of direct recording calls", () => {
		const mixed = { ...catalog, recordings: [recording("private", "laugh", false), ...catalog.recordings] }
		expect(resolveSoundSequence("laugh", mixed)[0]).toMatchObject({ recording: { id: "a" } })
		expect(resolveSoundSequence("greeting", mixed)[0]).toMatchObject({ recording: { id: "private" } })
		const result = resolveSoundSequence("greeting laugh", mixed, { choose: (count) => (count === 3 ? 1 : 0) })
		expect(result.filter((step) => step.type === "sound").map((step) => step.recording.id)).toEqual(["a", "c", "b"])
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
