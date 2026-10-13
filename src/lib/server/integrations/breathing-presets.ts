import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { appRoot } from "../core/app-root"
import { userDataDir } from "../core/users"

const exec = promisify(execFile)
const MAX_BYTES = 16 * 1024 * 1024
const MIN_PRESET_SECONDS = 15
let generationBusy = false
let presetEditing = false

export class BreathingPresetBusyError extends Error {}

/** Editing and generation share admission; no inference can race a library mutation. */
export async function editBreathingPresets<T>(work: () => Promise<T>): Promise<T> {
	assertBreathingPresetEditable()
	if (presetEditing) throw new BreathingPresetBusyError("Another breathing preset edit is in progress")
	presetEditing = true
	try {
		return await work()
	} finally {
		presetEditing = false
	}
}

export interface BreathingPreset {
	version: 1
	description: string
	key: string
	filename: string
	displayName?: string
	cyclesRequested: number
	takesGenerated?: number
	durationSeconds: number
	createdAt: string
	modelRevision: string
	adapter: string
	prompt?: string
	jobId?: string
	sessionId?: string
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

export interface BreathingMediaFile {
	filename: string
	displayName: string
	sizeBytes: number
	createdAt: number
	description?: string
	people?: string[]
	tags?: string[]
	provenance?: import("../chat/assets").MediaProvenance
}

/** Inventory reads metadata only; even an incomplete or corrupt preset stays manageable. */
export async function getBreathingMediaFile(filename: string): Promise<BreathingMediaFile | null> {
	if (!/^[a-z0-9-]{1,100}\.wav$/.test(filename)) throw new Error("Invalid breathing preset filename")
	const dir = breathingPresetDir()
	let info
	try {
		info = await lstat(join(dir, filename))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
		throw error
	}
	if (!info.isFile()) return null
	let displayName = filename
	let createdAt = info.mtimeMs
	let provenance: BreathingMediaFile["provenance"]
	try {
		const metadata = JSON.parse(
			(await readRegularFile(join(dir, filename.replace(/\.wav$/, ".json")), 16 * 1024)).toString("utf8"),
		) as Partial<BreathingPreset> | null
		if (typeof metadata?.displayName === "string" && metadata.displayName.trim()) displayName = metadata.displayName
		if (typeof metadata?.createdAt === "string" && Number.isFinite(Date.parse(metadata.createdAt)))
			createdAt = Date.parse(metadata.createdAt)
		if (typeof metadata?.description === "string")
			provenance = {
				tool: "start_breathing",
				prompt: typeof metadata.prompt === "string" ? metadata.prompt : metadata.description,
				job_id: typeof metadata.jobId === "string" ? metadata.jobId : null,
				session_id: typeof metadata.sessionId === "string" ? metadata.sessionId : null,
				parameters: {
					cycles: metadata.cyclesRequested ?? null,
					duration_seconds: metadata.durationSeconds ?? null,
					model_revision: metadata.modelRevision ?? null,
					adapter: metadata.adapter ?? null,
				},
			}
	} catch {
		// Playback validates complete metadata separately. Browsing/deletion must still work.
	}
	const label = await presetLabel(dir, filename)
	displayName = label.displayName ?? displayName
	return {
		filename,
		displayName,
		description: label.description ?? "",
		people: label.people ?? [],
		tags: label.tags ?? [],
		sizeBytes: info.size,
		createdAt,
		...(provenance ? { provenance } : {}),
	}
}

async function presetLabel(
	dir: string,
	filename: string,
): Promise<{ displayName?: string; description?: string; people?: string[]; tags?: string[] }> {
	try {
		const label = JSON.parse(
			(await readRegularFile(join(dir, `${filename}.label.json`), Infinity)).toString("utf8"),
		) as { displayName?: unknown; description?: unknown; people?: unknown; tags?: unknown } | null
		return {
			...(typeof label?.displayName === "string" && label.displayName.trim()
				? { displayName: label.displayName }
				: {}),
			...(typeof label?.description === "string" ? { description: label.description } : {}),
			...(Array.isArray(label?.people) && label.people.every((person) => typeof person === "string")
				? { people: label.people }
				: {}),
			...(Array.isArray(label?.tags) && label.tags.every((tag) => typeof tag === "string")
				? { tags: label.tags }
				: {}),
		}
	} catch {
		return {}
	}
}

async function presetDisplayName(dir: string, filename: string): Promise<string | null> {
	return (await presetLabel(dir, filename)).displayName ?? null
}

export async function listBreathingMediaFiles(): Promise<BreathingMediaFile[]> {
	let files
	try {
		files = await readdir(breathingPresetDir())
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
		throw error
	}
	const entries = await Promise.all(
		files.filter((file) => /^[a-z0-9-]{1,100}\.wav$/.test(file)).map(getBreathingMediaFile),
	)
	return entries.filter((entry): entry is BreathingMediaFile => entry !== null)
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
	const displayName = await presetDisplayName(dir, filename)
	return displayName ? { ...metadata, displayName } : metadata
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

/** Library edits change the label, never the cache identity used by playback. */
export async function renameBreathingPreset(filename: string, displayName: string): Promise<void> {
	await updateBreathingMedia(filename, { filename: displayName })
}

export async function updateBreathingMedia(
	filename: string,
	metadata: import("@clara/shared").MediaUpdate,
): Promise<void> {
	assertBreathingPresetEditable()
	if (!(await getBreathingMediaFile(filename))) throw new Error("The selected breathing preset is missing")
	// Keep library labels separate from generator provenance, including for incomplete files.
	const path = join(breathingPresetDir(), `${filename}.label.json`)
	const temporary = `${path}.${createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 16)}.tmp`
	try {
		await writeFile(
			temporary,
			JSON.stringify({
				...(await presetLabel(breathingPresetDir(), filename)),
				...(metadata.filename === undefined ? {} : { displayName: metadata.filename }),
				...(metadata.description === undefined ? {} : { description: metadata.description }),
				...(metadata.people === undefined ? {} : { people: metadata.people }),
				...(metadata.tags === undefined ? {} : { tags: metadata.tags }),
			}) + "\n",
			{ mode: 0o600 },
		)
		await rename(temporary, path)
	} finally {
		await rm(temporary, { force: true })
	}
}

export async function deleteBreathingPreset(filename: string): Promise<void> {
	assertBreathingPresetEditable()
	if (!(await getBreathingMediaFile(filename))) throw new Error("The selected breathing preset is missing")
	await rm(join(breathingPresetDir(), filename), { force: true })
	await rm(join(breathingPresetDir(), filename.replace(/\.wav$/, ".json")), { force: true })
	await rm(join(breathingPresetDir(), `${filename}.label.json`), { force: true })
}

export function assertBreathingPresetEditable(): void {
	if (generationBusy)
		throw new BreathingPresetBusyError("Wait for breathing generation to complete before editing presets")
}

export async function getBreathingPreset(
	descriptionValue: string,
	cycles = 3,
	signal?: AbortSignal,
	origin?: { jobId?: string; sessionId?: string },
): Promise<{ preset: BreathingPreset; path: string; cached: boolean }> {
	signal?.throwIfAborted()
	if (presetEditing) throw new BreathingPresetBusyError("Wait for the breathing preset edit to complete")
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
	if (presetEditing) throw new BreathingPresetBusyError("Wait for the breathing preset edit to complete")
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
			...(typeof generated.prompt === "string" ? { prompt: generated.prompt } : {}),
			...(origin?.jobId ? { jobId: origin.jobId } : {}),
			...(origin?.sessionId ? { sessionId: origin.sessionId } : {}),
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
