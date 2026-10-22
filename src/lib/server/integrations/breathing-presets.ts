import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { userDataDir } from "../core/users"

/** Archived generated files remain ordinary user media; this module never generates audio. */
export class BreathingPresetBusyError extends Error {}
let editing = false
export async function editBreathingPresets<T>(work: () => Promise<T>): Promise<T> {
	if (editing) throw new BreathingPresetBusyError("Another archive edit is in progress")
	editing = true
	try {
		return await work()
	} finally {
		editing = false
	}
}
export function breathingPresetDir(): string {
	return join(userDataDir(), "breathing-presets")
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

/** Library edits change the label, never the cache identity used by playback. */
export async function renameBreathingPreset(filename: string, displayName: string): Promise<void> {
	await updateBreathingMedia(filename, { filename: displayName })
}

export async function updateBreathingMedia(
	filename: string,
	metadata: import("@clara/shared").MediaUpdate,
): Promise<void> {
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
	if (!(await getBreathingMediaFile(filename))) throw new Error("The selected breathing preset is missing")
	await rm(join(breathingPresetDir(), filename), { force: true })
	await rm(join(breathingPresetDir(), filename.replace(/\.wav$/, ".json")), { force: true })
	await rm(join(breathingPresetDir(), `${filename}.label.json`), { force: true })
}

export async function listBreathingMediaFiles(): Promise<BreathingMediaFile[]> {
	let files: string[]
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
