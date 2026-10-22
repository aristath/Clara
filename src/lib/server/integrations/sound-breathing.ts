import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { parseSoundSequence, resolveSoundSequence, type SoundCatalog, type SoundStep } from "@clara/shared"
import { userDataDir } from "../core/users"
import { writeAtomicFile } from "../files/atomic"
import { loadSoundCatalog, soundRecordingPath } from "./sound-library"
import type { BreathingPreset } from "./breathing-output"
import { breathingPresetDir } from "./breathing-presets"
import { lstat } from "node:fs/promises"

/** Resolve the entire vocabulary once; the player chooses fresh branches from decoded samples every cycle. */
export async function prepareSoundLoop(
	name: string,
	catalog: SoundCatalog,
	includeDisabled = false,
): Promise<{ preset: BreathingPreset; path: string; sequence: true }> {
	const selected = catalog.presets.find(
		(preset) => preset.name === name && preset.loop && (includeDisabled || preset.enabled),
	)
	if (!selected) throw new Error(`Looping sound preset is unavailable: ${name}`)
	resolveSoundSequence(name, catalog, { includeDisabled })
	const presets: Record<string, SoundStep[]> = Object.create(null) as Record<string, SoundStep[]>
	const recordings: Record<string, string[]> = Object.create(null) as Record<string, string[]>
	const visit = async (name: string): Promise<void> => {
		if (presets[name] || recordings[name]) return
		const preset = catalog.presets.find((item) => item.name === name && (includeDisabled || item.enabled))
		if (preset) {
			const steps = parseSoundSequence(preset.sequence)
			presets[name] = steps
			for (const step of steps) {
				if (step.type === "sound") await visit(step.name)
				else if (step.type === "oneOf") for (const choice of step.names) await visit(choice)
			}
		} else {
			recordings[name] = await Promise.all(
				catalog.recordings
					.filter((item) => item.name === name && (includeDisabled || item.enabled))
					.map((item) => soundRecordingPath(item.id)),
			)
		}
	}
	await visit(name)
	const manifest = JSON.stringify({ version: 1, name, presets, recordings })
	const directory = join(userDataDir(), "sound-cache")
	await mkdir(directory, { recursive: true, mode: 0o700 })
	const path = join(directory, `${createHash("sha256").update(manifest).digest("hex")}.loop.json`)
	writeAtomicFile(path, manifest + "\n")
	return {
		path,
		sequence: true,
		preset: { filename: `sfx:${name}`, displayName: name, description: selected.description || name },
	}
}

export async function getDefaultBreathingPreset(
	filename: string,
): Promise<{ preset: BreathingPreset; path: string; sequence?: boolean }> {
	if (filename.startsWith("sfx:")) return prepareSoundLoop(filename.slice(4), await loadSoundCatalog(), true)
	// Preserve existing user-owned audio as a saved-file fallback, without the retired generator.
	if (!/^[a-z0-9-]{1,100}\.wav$/.test(filename)) throw new Error("Select a looping sound preset")
	const path = join(breathingPresetDir(), filename)
	const info = await lstat(path)
	if (!info.isFile() || info.isSymbolicLink()) throw new Error("Saved breathing audio is unavailable")
	return { path, preset: { filename, description: filename } }
}
