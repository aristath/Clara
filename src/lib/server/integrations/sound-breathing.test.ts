import { readFile, readdir } from "node:fs/promises"
import { dirname } from "node:path"
import { expect, it } from "vitest"
import { loadSoundCatalog, saveSoundCatalog } from "./sound-library"
import { getDefaultBreathingPreset, prepareSoundLoop } from "./sound-breathing"

it("prepares a sample-only loop with every oneOf alternative and no rendered WAV or inference", async () => {
	const catalog = await loadSoundCatalog()
	const names = ["v1-laugh-short-01.opus", "v1-laugh-short-02.opus"]
	for (const [index, filename] of names.entries()) {
		const take = catalog.recordings.find((item) => item.file === filename)!
		take.name = `take-${index}`
	}
	catalog.presets.push({
		name: "relaxed",
		description: "",
		sequence: "oneOf(take-0,take-1) pause-1s",
		loop: true,
		enabled: false,
	})
	await saveSoundCatalog(catalog)
	const result = await getDefaultBreathingPreset("sfx:relaxed")
	const manifest = JSON.parse(await readFile(result.path, "utf8")) as {
		presets: Record<string, unknown>
		recordings: Record<string, string[]>
	}
	expect(result.sequence).toBe(true)
	expect(manifest.presets.relaxed).toEqual([
		{ type: "oneOf", names: ["take-0", "take-1"] },
		{ type: "pause", milliseconds: 1000 },
	])
	expect(Object.keys(manifest.recordings)).toEqual(["take-0", "take-1"])
	expect((await readdir(dirname(result.path))).every((name) => name.endsWith(".loop.json"))).toBe(true)
	await expect(getDefaultBreathingPreset("sfx:unknown")).rejects.toThrow("unavailable")
	catalog.revision = (await loadSoundCatalog()).revision
	catalog.presets[0].loop = false
	await saveSoundCatalog(catalog)
	await expect(getDefaultBreathingPreset("sfx:relaxed")).rejects.toThrow("Looping")
})

it("prepares all private dependencies of an available loop while keeping private roots unavailable", async () => {
	const catalog = await loadSoundCatalog()
	const take = catalog.recordings.find((item) => item.file === "v1-laugh-short-01.opus")!
	take.name = "private-take"
	take.enabled = false
	catalog.presets.push(
		{ name: "private-part", description: "", sequence: "private-take", enabled: false },
		{
			name: "public-loop",
			description: "",
			sequence: "oneOf(private-take,private-part) pause-1s",
			enabled: true,
			loop: true,
		},
	)
	const result = await prepareSoundLoop("public-loop", catalog)
	const manifest = JSON.parse(await readFile(result.path, "utf8")) as {
		presets: Record<string, unknown>
		recordings: Record<string, string[]>
	}
	expect(manifest.presets["private-part"]).toEqual([{ type: "sound", name: "private-take" }])
	expect(manifest.recordings["private-take"]).toHaveLength(1)
	catalog.presets.at(-1)!.enabled = false
	await expect(prepareSoundLoop("public-loop", catalog)).rejects.toThrow("unavailable")
})
