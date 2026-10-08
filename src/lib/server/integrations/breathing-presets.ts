import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { appRoot } from "../core/app-root"
import { userDataDir } from "../core/users"

const exec = promisify(execFile)
const MAX_BYTES = 16 * 1024 * 1024
const MIN_PRESET_SECONDS = 15
let generationBusy = false

export interface BreathingPreset {
	version: 1
	description: string
	key: string
	filename: string
	cyclesRequested: number
	takesGenerated?: number
	durationSeconds: number
	createdAt: string
	modelRevision: string
	adapter: string
}

export function breathingDescription(value: string): string {
	const description = value.normalize("NFKC").trim().replace(/\s+/g, " ")
	if (
		!description ||
		description.length > 500 ||
		[...description].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
	)
		throw new Error("Breathing description must contain 1–500 characters without control characters")
	return description
}

export function breathingPresetKey(description: string): string {
	return breathingDescription(description).toLowerCase()
}

export function breathingPresetDir(): string {
	return join(userDataDir(), "breathing-presets")
}

async function readRegularFile(path: string, limit: number): Promise<Buffer> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		const info = await handle.stat()
		if (!info.isFile() || info.size > limit) throw new Error("Breathing preset file exceeds its size limit")
		return await handle.readFile()
	} finally {
		await handle.close()
	}
}

/** The generator emits canonical mono, 48 kHz PCM16 WAV. Reject malformed cache entries. */
export function validateBreathingWav(bytes: Buffer, minimumSeconds = MIN_PRESET_SECONDS): number {
	if (
		bytes.length < 44 ||
		bytes.length > MAX_BYTES ||
		bytes.toString("ascii", 0, 4) !== "RIFF" ||
		bytes.toString("ascii", 8, 16) !== "WAVEfmt " ||
		bytes.readUInt32LE(4) !== bytes.length - 8 ||
		bytes.readUInt32LE(16) !== 16 ||
		bytes.readUInt16LE(20) !== 1 ||
		bytes.readUInt16LE(22) !== 1 ||
		bytes.readUInt32LE(24) !== 48000 ||
		bytes.readUInt32LE(28) !== 96000 ||
		bytes.readUInt16LE(32) !== 2 ||
		bytes.readUInt16LE(34) !== 16 ||
		bytes.toString("ascii", 36, 40) !== "data" ||
		bytes.readUInt32LE(40) !== bytes.length - 44 ||
		(bytes.length - 44) % 2 !== 0
	)
		throw new Error("Invalid breathing preset WAV; cached presets must be mono 48 kHz PCM16")
	const duration = (bytes.length - 44) / 96000
	if (duration < minimumSeconds || duration > 120)
		throw new Error(`Breathing preset must contain ${minimumSeconds}–120 seconds of audio`)
	let peak = 0
	for (let i = 44; i < bytes.length; i += 2) peak = Math.max(peak, Math.abs(bytes.readInt16LE(i)))
	if (peak < 16) throw new Error("Breathing preset contains no audible signal")
	return duration
}

async function readPreset(dir: string, filename: string): Promise<BreathingPreset | null> {
	let bytes: Buffer
	try {
		bytes = await readRegularFile(join(dir, filename.replace(/\.wav$/, ".json")), 16 * 1024)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			let audio: Buffer | undefined
			try {
				audio = await readRegularFile(join(dir, filename), MAX_BYTES)
			} catch (audioError) {
				if ((audioError as NodeJS.ErrnoException).code !== "ENOENT") throw audioError
			}
			if (audio)
				throw new Error(`Breathing preset ${filename} has no metadata; inspect it before replacing it`, {
					cause: error,
				})
			return null
		}
		throw error
	}
	const metadata = JSON.parse(bytes.toString("utf8")) as BreathingPreset
	if (
		metadata.version !== 1 ||
		metadata.filename !== filename ||
		typeof metadata.description !== "string" ||
		metadata.key !== breathingPresetKey(metadata.description) ||
		!Number.isInteger(metadata.cyclesRequested) ||
		metadata.cyclesRequested < 1 ||
		metadata.cyclesRequested > 4
	)
		throw new Error("Invalid breathing preset metadata")
	// Recognize valid legacy short presets so start can upgrade them, without treating corruption as a miss.
	const duration = validateBreathingWav(await readRegularFile(join(dir, filename), MAX_BYTES), 0.5)
	if (duration !== metadata.durationSeconds) throw new Error("Breathing preset audio and metadata disagree")
	return metadata
}

function presetNames(key: string): string[] {
	const slug =
		key
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 80)
			.replace(/-$/, "") || "breathing"
	return [`${slug}.wav`, `${slug}-${createHash("sha256").update(key).digest("hex").slice(0, 16)}.wav`]
}

export async function listBreathingPresets(): Promise<BreathingPreset[]> {
	const dir = breathingPresetDir()
	let files: string[]
	try {
		files = await readdir(dir)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
	const presets: BreathingPreset[] = []
	for (const file of files.sort()) {
		if (!/^[a-z0-9-]+\.wav$/.test(file)) continue
		const preset = await readPreset(dir, file)
		if (preset) presets.push(preset)
	}
	return presets
}

/** Settings defaults only use saved audio; never start inference implicitly. */
export async function getSavedBreathingPreset(filename: string): Promise<{ preset: BreathingPreset; path: string }> {
	if (!/^[a-z0-9-]{1,100}\.wav$/.test(filename)) throw new Error("Invalid breathing preset filename")
	const dir = breathingPresetDir()
	const preset = await readPreset(dir, filename)
	if (!preset) throw new Error("The selected breathing preset is missing")
	if (preset.durationSeconds < MIN_PRESET_SECONDS)
		throw new Error(
			"The selected breathing preset is shorter than 15 seconds; upgrade it with start_breathing first",
		)
	return { preset, path: join(dir, filename) }
}

export async function getBreathingPreset(
	descriptionValue: string,
	cycles = 3,
	signal?: AbortSignal,
): Promise<{ preset: BreathingPreset; path: string; cached: boolean }> {
	signal?.throwIfAborted()
	const description = breathingDescription(descriptionValue)
	const key = breathingPresetKey(description)
	if (!Number.isInteger(cycles) || cycles < 1 || cycles > 4) throw new Error("cycles must be an integer from 1 to 4")
	const dir = breathingPresetDir()
	await mkdir(dir, { recursive: true, mode: 0o700 })
	let filename = ""
	for (const name of presetNames(key)) {
		const preset = await readPreset(dir, name)
		if (preset?.key === key) {
			if (preset.durationSeconds >= MIN_PRESET_SECONDS) return { preset, path: join(dir, name), cached: true }
			filename = name
		}
		if (!preset && !filename) filename = name
	}
	if (!filename) throw new Error("Breathing preset filename collision")
	if (generationBusy) throw new Error("Another breathing preset is being generated; wait for it to complete")
	generationBusy = true
	const runtime = process.env.CLARA_BREATHING_ROOT ?? join(homedir(), "clara-breathing")
	let lock: Awaited<ReturnType<typeof open>> | undefined
	let temp: string | undefined
	try {
		// Separate processes share this admission lock. It is never removed by a non-owner.
		lock = await open(join(runtime, "generation.lock"), "wx", 0o600)
		// Another process may have published a preset between our lookup and lock acquisition.
		filename = ""
		for (const name of presetNames(key)) {
			const preset = await readPreset(dir, name)
			if (preset?.key === key) {
				if (preset.durationSeconds >= MIN_PRESET_SECONDS) return { preset, path: join(dir, name), cached: true }
				filename = name
			}
			if (!preset && !filename) filename = name
		}
		if (!filename) throw new Error("Breathing preset filename collision")
		temp = await mkdtemp(join(dir, ".generate-"))
		const request = join(temp, "request.json")
		const output = join(temp, "output.wav")
		await writeFile(request, JSON.stringify({ description, cycles }), { mode: 0o600 })
		await exec(
			join(runtime, ".venv", "bin", "python"),
			[join(appRoot(), "scripts", "clara-breathing-generate.py"), "--request", request, "--output", output],
			{
				timeout: 3_600_000,
				maxBuffer: 1024 * 1024,
				signal,
				killSignal: "SIGKILL",
				env: {
					...process.env,
					CLARA_BREATHING_ROOT: runtime,
					CUDA_VISIBLE_DEVICES: "",
					HIP_VISIBLE_DEVICES: "",
					HF_HUB_OFFLINE: "1",
					TRANSFORMERS_OFFLINE: "1",
					TOKENIZERS_PARALLELISM: "false",
				},
			},
		)
		signal?.throwIfAborted()
		const durationSeconds = validateBreathingWav(await readRegularFile(output, MAX_BYTES))
		const generated = JSON.parse((await readRegularFile(`${output}.json`, 16 * 1024)).toString("utf8")) as Record<
			string,
			unknown
		>
		if (typeof generated.modelRevision !== "string" || typeof generated.adapter !== "string")
			throw new Error("Breathing generator returned invalid provenance")
		if (
			generated.takesGenerated !== undefined &&
			(typeof generated.takesGenerated !== "number" ||
				!Number.isInteger(generated.takesGenerated) ||
				generated.takesGenerated < cycles ||
				generated.takesGenerated > 64)
		)
			throw new Error("Breathing generator returned an invalid take count")
		const preset: BreathingPreset = {
			version: 1,
			description,
			key,
			filename,
			cyclesRequested: cycles,
			...(typeof generated.takesGenerated === "number" ? { takesGenerated: generated.takesGenerated } : {}),
			durationSeconds,
			createdAt: new Date().toISOString(),
			modelRevision: generated.modelRevision,
			adapter: generated.adapter,
		}
		await writeFile(join(temp, "metadata.json"), JSON.stringify(preset, null, 2) + "\n", { mode: 0o600 })
		await rename(output, join(dir, filename))
		await rename(join(temp, "metadata.json"), join(dir, filename.replace(/\.wav$/, ".json")))
		return { preset, path: join(dir, filename), cached: false }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST")
			throw new Error(
				"Another breathing generation owns the CPU worker lock; check that process before retrying",
				{ cause: error },
			)
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error("CPU breathing runtime is not installed. Run scripts/provision-clara-breathing.sh first.", {
				cause: error,
			})
		throw error
	} finally {
		try {
			await Promise.allSettled([
				...(temp ? [rm(temp, { recursive: true, force: true })] : []),
				...(lock ? [lock.close().then(() => rm(join(runtime, "generation.lock"), { force: true }))] : []),
			])
		} finally {
			generationBusy = false
		}
	}
}
