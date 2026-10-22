import { execFileSync } from "node:child_process"
import { readdir } from "node:fs/promises"
import { dirname } from "node:path"
import { expect, it } from "vitest"
import { loadSoundCatalog, saveSoundCatalog } from "./sound-library"
import { getDefaultBreathingPreset } from "./sound-breathing"

it("builds a compressed idle loop from an enabled preset without retaining temporary WAVs", async () => {
	const catalog = await loadSoundCatalog()
	const take = catalog.recordings.find((item) => item.file === "v1-laugh-short-01.opus")!
	take.name = "chuckle"
	take.enabled = true
	catalog.presets.push({
		name: "two-sounds",
		description: "Two whole recordings with a pause",
		sequence: "chuckle pause-1s chuckle",
		enabled: true,
	})
	await saveSoundCatalog(catalog)
	const result = await getDefaultBreathingPreset("sfx:two-sounds")
	expect(result.path).toMatch(/\.opus$/)
	expect(result.preset).toMatchObject({ filename: "sfx:two-sounds", modelRevision: "sample-library", adapter: "sfx" })
	const decoded = execFileSync("ffmpeg", ["-v", "error", "-i", result.path, "-f", "s16le", "pipe:1"])
	expect(decoded.length / 2 / 48000).toBe(result.preset.durationSeconds)
	expect((await readdir(dirname(result.path))).every((name) => name.endsWith(".opus"))).toBe(true)
	await expect(getDefaultBreathingPreset("sfx:unknown")).rejects.toThrow("unavailable")
})
