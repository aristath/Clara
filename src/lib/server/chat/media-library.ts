import { join } from "node:path"
import type { Asset, MediaLibraryItem, MediaLibraryOptions, MediaLibraryPage, MediaUpdate } from "@clara/shared"
import { getUserStateHandle } from "../core/user-db"
import { loadSettings, saveUserPreferences } from "../core/settings"
import {
	breathingPresetDir,
	deleteBreathingPreset,
	editBreathingPresets,
	getBreathingMediaFile,
	listBreathingMediaFiles,
	updateBreathingMedia,
	type BreathingMediaFile,
} from "../integrations/breathing-presets"
import { breathingSelection } from "../integrations/breathing-output"
import { configureDefaultBreathing, endBreathing } from "../integrations/breathing"
import {
	assetFromRow,
	deleteAsset,
	getAsset,
	getAssetPath,
	getAssetProvenance,
	getAssetWithSha256,
	validAssetFilename,
	type AssetRow,
	type MediaProvenance,
} from "./assets"

const PRESET_PREFIX = "breathing:"

function filenameSearch(value: string): string {
	return value.normalize("NFKC").toLowerCase().replaceAll("ς", "σ")
}

function presetAsset(preset: BreathingMediaFile): Asset {
	const id = PRESET_PREFIX + preset.filename
	return {
		id,
		filename: preset.displayName,
		mimeType: "audio/wav",
		sizeBytes: preset.sizeBytes,
		url: `/api/media/${encodeURIComponent(id)}`,
		source: "breathing",
		createdAt: preset.createdAt,
		description: preset.description ?? "",
		people: preset.people ?? [],
		tags: preset.tags ?? [],
	}
}

export async function listMedia(options: MediaLibraryOptions): Promise<MediaLibraryPage> {
	const keywords = [...new Set(mediaLabels(options.keywords, "keywords").map(filenameSearch))]
	const limit = options.limit ?? (keywords.length ? 10 : 48)
	const offset = options.offset ?? 0
	const clauses: string[] = []
	const bindings: string[] = []
	const search = filenameSearch(options.search?.trim() ?? "")
	const tags = mediaLabels(options.tags, "tags")
	const people = mediaLabels(options.people, "people")
	const db = getUserStateHandle().db
	if (search || tags.length || people.length || keywords.length)
		db.function("media_casefold", { deterministic: true }, (value: unknown) => filenameSearch(String(value)))
	if (search) {
		clauses.push(
			"(instr(media_casefold(filename), ?) > 0 OR instr(media_casefold(description), ?) > 0 OR EXISTS (SELECT 1 FROM json_each(assets.people) WHERE instr(media_casefold(value), ?) > 0) OR EXISTS (SELECT 1 FROM json_each(assets.tags) WHERE instr(media_casefold(value), ?) > 0))",
		)
		bindings.push(search, search, search, search)
	}
	for (const [field, labels] of [
		["tags", tags],
		["people", people],
	] as const) {
		for (const label of labels) {
			clauses.push(`EXISTS (SELECT 1 FROM json_each(assets.${field}) WHERE media_casefold(value) = ?)`)
			bindings.push(filenameSearch(label))
		}
	}
	const keywordMatches = `media_casefold(value) IN (${keywords.map(() => "?").join(",")})`
	const score = keywords.length
		? `(SELECT count(DISTINCT media_casefold(value)) FROM json_each(assets.tags) WHERE ${keywordMatches})`
		: "0"
	if (keywords.length) {
		clauses.push(`EXISTS (SELECT 1 FROM json_each(assets.tags) WHERE ${keywordMatches})`)
		bindings.push(...keywords)
	}
	const ranked = (asset: Asset): MediaLibraryItem => {
		if (!keywords.length) return asset
		const labels = new Set((asset.tags ?? []).map(filenameSearch))
		const matched_keywords = keywords.filter((keyword) => labels.has(keyword))
		return { ...asset, matched_keywords, match_count: matched_keywords.length }
	}
	if (options.kind && options.kind !== "all") {
		clauses.push(
			options.kind === "other"
				? "mime_type NOT LIKE 'image/%' AND mime_type NOT LIKE 'audio/%' AND mime_type NOT LIKE 'video/%'"
				: "mime_type LIKE ?",
		)
		if (options.kind !== "other") bindings.push(`${options.kind}/%`)
	}
	if (options.source === "generated") clauses.push("source IN ('tool', 'generated')")
	if (options.source === "uploaded") clauses.push("source IN ('upload', 'camera')")
	const where = clauses.length ? " WHERE " + clauses.join(" AND ") : ""
	const totals = db
		.prepare(`SELECT count(*) AS total, coalesce(sum(size_bytes), 0) AS sizeBytes FROM assets${where}`)
		.get(...bindings) as { total: number; sizeBytes: number }
	const presets =
		(options.kind && options.kind !== "audio" && options.kind !== "all") || options.source === "uploaded"
			? []
			: await listBreathingMediaFiles()
	const breathing = presets
		.filter(
			(preset) =>
				tags.every((tag) =>
					(preset.tags ?? []).some((value) => filenameSearch(value) === filenameSearch(tag)),
				) &&
				people.every((person) =>
					(preset.people ?? []).some((value) => filenameSearch(value) === filenameSearch(person)),
				),
		)
		.filter(
			(preset) =>
				!search ||
				[preset.displayName, preset.description ?? "", ...(preset.people ?? []), ...(preset.tags ?? [])].some(
					(text) => filenameSearch(text).includes(search),
				),
		)
		.map(presetAsset)
		.map(ranked)
		.filter((asset) => !keywords.length || (asset.match_count ?? 0) > 0)
	// A preset can shift the requested stored-file window by at most the preset count.
	const assetOffset = Math.max(0, offset - breathing.length)
	const rows = db
		.prepare(
			`SELECT *${keywords.length ? `, ${score} AS match_count` : ""} FROM assets${where} ORDER BY ${keywords.length ? "match_count DESC, " : ""}created_at DESC, id ASC LIMIT ? OFFSET ?`,
		)
		.all(...keywords, ...bindings, limit + breathing.length, assetOffset) as AssetRow[]
	const items = [...rows.map(assetFromRow).map(ranked), ...breathing].sort(
		(a, b) =>
			(b.match_count ?? 0) - (a.match_count ?? 0) ||
			(b.createdAt ?? 0) - (a.createdAt ?? 0) ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	)
	return {
		items: items.slice(offset - assetOffset, offset - assetOffset + limit),
		total: totals.total + breathing.length,
		sizeBytes: totals.sizeBytes + breathing.reduce((total, item) => total + item.sizeBytes, 0),
	}
}

/** Vocabulary comes from owned media already bearing the requested tag. */
export async function getAvailableAssetTags(existingTag: string): Promise<string[]> {
	const filter = filenameSearch(existingTag.trim())
	const db = getUserStateHandle().db
	db.function("media_casefold", { deterministic: true }, (value: unknown) => filenameSearch(String(value)))
	const rows = db
		.prepare(
			`SELECT DISTINCT media_casefold(label.value) AS tag
		FROM assets, json_each(assets.tags) AS label
		WHERE EXISTS (SELECT 1 FROM json_each(assets.tags) AS scope WHERE media_casefold(scope.value) = ?)`,
		)
		.all(filter) as { tag: string }[]
	const tags = new Set(rows.map(({ tag }) => tag))
	for (const preset of await listBreathingMediaFiles()) {
		if (!(preset.tags ?? []).some((tag) => filenameSearch(tag) === filter)) continue
		for (const tag of preset.tags ?? []) tags.add(filenameSearch(tag))
	}
	return [...tags].sort()
}

export async function getMedia(id: string): Promise<{ asset: Asset; path: string } | null> {
	if (id.startsWith(PRESET_PREFIX)) {
		const saved = await getBreathingMediaFile(id.slice(PRESET_PREFIX.length))
		return saved ? { asset: presetAsset(saved), path: join(breathingPresetDir(), saved.filename) } : null
	}
	const asset = getAsset(id)
	const path = getAssetPath(id)
	return asset && path ? { asset, path } : null
}

export async function getMediaDetails(id: string) {
	const media = await getMedia(id)
	if (!media) return null
	let provenance: MediaProvenance | null
	if (id.startsWith(PRESET_PREFIX)) {
		const preset = await getBreathingMediaFile(id.slice(PRESET_PREFIX.length))
		provenance = preset?.provenance ?? null
	} else provenance = getAssetProvenance(id)
	return {
		...media.asset,
		path: media.path,
		datetime: media.asset.createdAt === undefined ? null : new Date(media.asset.createdAt).toISOString(),
		sha256: id.startsWith(PRESET_PREFIX) ? null : (getAssetWithSha256(id)?.sha256 ?? null),
		tool: provenance?.tool ?? null,
		prompt: provenance?.prompt ?? null,
		job_id: provenance?.job_id ?? null,
		backend_job_id: provenance?.backend_job_id ?? null,
		session_id: provenance?.session_id ?? null,
		generation_parameters: provenance?.parameters ?? null,
	}
}

/** Shared label validation for metadata and exact-match filters. */
export function mediaLabels(value: unknown, field: string): string[] {
	if (value === undefined) return []
	if (!Array.isArray(value) || value.some((label) => typeof label !== "string" || !label.trim()))
		throw new Error(`${field} must be an array of nonempty strings`)
	return [...new Set((value as string[]).map((label) => label.trim()))]
}

/** Validate the whole patch before writing; omitted fields are preserved. */
export function validMediaUpdate(value: unknown): MediaUpdate {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected media metadata")
	const body = value as Record<string, unknown>
	const update: MediaUpdate = {}
	if (Object.hasOwn(body, "filename")) update.filename = validAssetFilename(body.filename)
	if (Object.hasOwn(body, "description")) {
		if (typeof body.description !== "string") throw new Error("description must be a string")
		update.description = body.description
	}
	for (const field of ["people", "tags"] as const) {
		if (!Object.hasOwn(body, field)) continue
		if (body[field] === undefined) throw new Error(`${field} must be an array of nonempty strings`)
		update[field] = mediaLabels(body[field], field)
	}
	if (!Object.keys(update).length) throw new Error("Provide filename, description, people or tags")
	return update
}

export async function updateMedia(id: string, value: unknown): Promise<Asset | null> {
	const update = validMediaUpdate(value)
	if (!id.startsWith(PRESET_PREFIX)) {
		const columns: string[] = []
		const bindings: string[] = []
		for (const [field, value] of Object.entries(update)) {
			columns.push(`${field} = ?`)
			bindings.push(field === "people" || field === "tags" ? JSON.stringify(value) : (value as string))
		}
		getUserStateHandle()
			.db.prepare(`UPDATE assets SET ${columns.join(", ")} WHERE id = ?`)
			.run(...bindings, id)
		return getAsset(id)
	}
	return editBreathingPresets(async () => {
		if (!(await getMedia(id))) return null
		await updateBreathingMedia(id.slice(PRESET_PREFIX.length), update)
		return (await getMedia(id))!.asset
	})
}

export async function renameMedia(id: string, filename: unknown): Promise<Asset | null> {
	return updateMedia(id, { filename })
}

export async function deleteMedia(id: string): Promise<boolean> {
	if (!id.startsWith(PRESET_PREFIX)) return deleteAsset(id)
	const wasActive = await editBreathingPresets(async () => {
		if (!(await getMedia(id))) return null
		const filename = id.slice(PRESET_PREFIX.length)
		const settings = await loadSettings()
		if (settings.defaultBreathingPreset === filename)
			await saveUserPreferences({ ...settings, defaultBreathingPreset: "" })
		const active = breathingSelection()?.preset.filename === filename
		if (active) await endBreathing()
		await deleteBreathingPreset(filename)
		return active
	})
	if (wasActive === null) return false
	if (wasActive) {
		try {
			await configureDefaultBreathing(true)
		} catch (error) {
			// Deletion succeeded. Default playback records its own error in breathing status.
			console.error("Failed to restore breathing after media deletion:", error)
		}
	}
	return true
}
