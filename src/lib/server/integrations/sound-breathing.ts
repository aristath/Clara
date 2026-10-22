import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { userDataDir } from "../core/users"
import { getSavedBreathingPreset, type BreathingPreset } from "./breathing-presets"
import { loadSoundCatalog } from "./sound-library"
import { renderSoundSequence } from "./sound-renderer"

const exec = promisify(execFile)

export async function getDefaultBreathingPreset(filename: string): Promise<{ preset: BreathingPreset; path: string }> {
	if (!filename.startsWith("sfx:")) return getSavedBreathingPreset(filename)
	const name = filename.slice(4)
	const catalog = await loadSoundCatalog()
	const selected = catalog.presets.find((preset) => preset.name === name && preset.enabled)
	if (!selected) throw new Error(`Breathing sound preset is unavailable: ${name}`)
	const rendered = await renderSoundSequence(name, { catalog })
	if (rendered.durationSeconds < 0.5 || rendered.durationSeconds > 120)
		throw new Error("An idle breathing preset must last between 0.5 and 120 seconds per cycle.")
	const dir = join(userDataDir(), "sound-cache")
	await mkdir(dir, { recursive: true, mode: 0o700 })
	const key = createHash("sha256").update(rendered.audio).digest("hex")
	const path = join(dir, `${key}.opus`)
	const temporary = `${path}.${randomUUID()}.tmp`
	const pcm = `${temporary}.wav`
	try {
		await writeFile(pcm, rendered.audio, { flag: "wx", mode: 0o600 })
		await exec("ffmpeg", [
			"-nostdin",
			"-v",
			"error",
			"-n",
			"-i",
			pcm,
			"-c:a",
			"libopus",
			"-b:a",
			"96k",
			"-vbr",
			"on",
			"-application",
			"audio",
			"-f",
			"opus",
			temporary,
		])
		await rename(temporary, path)
	} finally {
		await Promise.all([rm(temporary, { force: true }), rm(pcm, { force: true })])
	}
	return {
		path,
		preset: {
			version: 1,
			filename,
			displayName: name,
			description: selected.description || name,
			key,
			cyclesRequested: 1,
			durationSeconds: rendered.durationSeconds,
			createdAt: new Date().toISOString(),
			modelRevision: "sample-library",
			adapter: "sfx",
		},
	}
}
