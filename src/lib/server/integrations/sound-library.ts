import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { readdir, realpath } from "node:fs/promises"
import { basename, dirname, join, relative, sep } from "node:path"
import {
	resolveSoundSequence,
	validateSoundName,
	type SoundCatalog,
	type SoundLabel,
	type SoundPreset,
	type SoundRecording,
} from "@clara/shared"
import { appRoot } from "../core/app-root"
import { userDataDir } from "../core/users"
import { writeAtomicFile } from "../files/atomic"
import { error } from "../http-kit"
import { isRecord } from "../records.ts"

interface StoredCatalog {
	version: 1
	labels: Record<string, SoundLabel>
	presets: SoundPreset[]
}

export function soundLibraryRoot(): string {
	return join(appRoot(), "data", "female-sounds")
}

function catalogPath(): string {
	return join(userDataDir(), "sound-library.json")
}

function storedCatalog(): { value: StoredCatalog; revision: string } {
	const path = catalogPath()
	if (!existsSync(path)) return { value: { version: 1, labels: {}, presets: [] }, revision: "missing" }
	if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
		throw new Error("Sound catalog must be a regular file")
	const text = readFileSync(path, "utf8")
	const value = JSON.parse(text) as StoredCatalog
	if (value.version !== 1 || !isRecord(value.labels) || !Array.isArray(value.presets))
		throw new Error("Invalid sound catalog")
	return { value, revision: createHash("sha256").update(text).digest("hex") }
}

async function recordings(): Promise<SoundRecording[]> {
	const root = soundLibraryRoot()
	const result: SoundRecording[] = []
	async function visit(directory: string): Promise<void> {
		const entries = await readdir(directory, { withFileTypes: true })
		for (const entry of entries) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) await visit(path)
			else if (entry.isFile() && entry.name.endsWith(".opus")) {
				const id = relative(root, path).split(sep).join("/")
				result.push({
					id,
					file: entry.name,
					folder: dirname(id) === "." ? "" : dirname(id),
					name: basename(entry.name, ".opus"),
					description: "",
					performer: /^v\d+-/.exec(entry.name)?.[0].slice(0, -1) ?? "",
					enabled: false,
				})
			}
		}
	}
	await visit(root)
	return result.sort((a, b) => a.id.localeCompare(b.id))
}

function withLabels(files: SoundRecording[], stored: StoredCatalog, revision: string): SoundCatalog {
	return {
		revision,
		recordings: files.map((file) => ({
			...file,
			...stored.labels[file.id],
			id: file.id,
			file: file.file,
			folder: file.folder,
		})),
		presets: stored.presets,
	}
}

export async function loadSoundCatalog(): Promise<SoundCatalog> {
	const files = await recordings()
	const stored = storedCatalog()
	return withLabels(files, stored.value, stored.revision)
}

/** Compact callable presets for the prompt; no inventory traversal or private components. */
export function soundCatalogContext(): string {
	const presets = storedCatalog()
		.value.presets.filter((preset) => preset.enabled === true)
		.map((preset) => ({ name: preset.name, description: preset.description, loop: preset.loop === true }))
	return presets.length ? JSON.stringify(presets) : ""
}

function text(value: unknown, field: string): string {
	if (typeof value !== "string") error(400, `${field} must be text`)
	return value.trim()
}

function label(value: Record<string, unknown>): SoundLabel {
	const name = text(value.name, "Name")
	try {
		validateSoundName(name)
	} catch (err) {
		error(400, (err as Error).message)
	}
	if (typeof value.enabled !== "boolean") error(400, "Available to Clara must be true or false")
	return {
		name,
		description: text(value.description, "Description"),
		performer: text(value.performer, "Performer"),
		enabled: value.enabled,
	}
}

async function updateSoundCatalog(input: unknown, persist: boolean, previewSequence?: string): Promise<SoundCatalog> {
	if (!isRecord(input) || !Array.isArray(input.recordings) || !Array.isArray(input.presets))
		error(400, "Invalid sound catalog")
	const files = await recordings()
	// Read and publish synchronously after inventory, so two saves cannot pass the same revision.
	const stored = storedCatalog()
	if (input.revision !== stored.revision) error(409, "The sound library changed. Reload it before saving.")
	const ids = new Set(files.map((file) => file.id))
	const labels: Record<string, SoundLabel> = Object.create(null) as Record<string, SoundLabel>
	for (const item of input.recordings) {
		if (!isRecord(item) || typeof item.id !== "string" || !ids.has(item.id) || labels[item.id])
			error(400, "Unknown or duplicate recording")
		labels[item.id] = label(item)
	}
	if (Object.keys(labels).length !== files.length) error(409, "The recordings changed. Reload the sound library.")
	const names = new Set(Object.values(labels).map((item) => item.name))
	const presets = input.presets.map((item): SoundPreset => {
		if (!isRecord(item)) error(400, "Invalid preset")
		if (item.loop !== undefined && typeof item.loop !== "boolean") error(400, "Preset loop must be true or false")
		const info = label({ ...item, performer: "" })
		if (names.has(info.name)) error(400, `Name already used: ${info.name}`)
		names.add(info.name)
		return {
			name: info.name,
			description: info.description,
			enabled: info.enabled,
			loop: item.loop === true,
			sequence: text(item.sequence, "Sequence"),
		}
	})
	const value: StoredCatalog = { version: 1, labels, presets }
	const catalog = withLabels(files, value, stored.revision)
	try {
		if (previewSequence !== undefined) {
			resolveSoundSequence(previewSequence, catalog, { includeDisabled: true })
		} else {
			for (const preset of presets) {
				resolveSoundSequence(preset.name, catalog, { includeDisabled: true })
			}
		}
	} catch (err) {
		error(400, (err as Error).message)
	}
	const content = `${JSON.stringify(value, null, 2)}\n`
	if (persist) writeAtomicFile(catalogPath(), content)
	return { ...catalog, revision: createHash("sha256").update(content).digest("hex") }
}

export function saveSoundCatalog(input: unknown): Promise<SoundCatalog> {
	return updateSoundCatalog(input, true)
}
export function previewSoundCatalog(input: unknown, sequence: string): Promise<SoundCatalog> {
	return updateSoundCatalog(input, false, sequence)
}

/** File IDs are inventory keys, never arbitrary host paths. Symlink escapes are rejected. */
export async function soundRecordingPath(id: string): Promise<string> {
	const catalog = await loadSoundCatalog()
	if (!catalog.recordings.some((file) => file.id === id)) error(404, "Sound recording not found")
	const root = await realpath(soundLibraryRoot())
	const path = await realpath(join(root, id))
	if (!path.startsWith(root + sep)) error(404, "Sound recording not found")
	return path
}

export async function availableSounds(): Promise<{
	sounds: { name: string; description: string; performers: string[]; takes: number }[]
	presets: SoundPreset[]
}> {
	const catalog = await loadSoundCatalog()
	const groups = new Map<string, SoundRecording[]>()
	for (const item of catalog.recordings.filter((recording) => recording.enabled))
		groups.set(item.name, [...(groups.get(item.name) ?? []), item])
	return {
		sounds: [...groups].map(([name, items]) => ({
			name,
			description: items
				.map((item) => item.description)
				.filter(Boolean)
				.join("; "),
			performers: [...new Set(items.map((item) => item.performer).filter(Boolean))],
			takes: items.length,
		})),
		presets: catalog.presets.filter((preset) => preset.enabled),
	}
}
