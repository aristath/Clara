import { join } from "node:path"
import { runWithUserContext } from "../core/users"
import type { Asset, MediaLibraryItem, MediaLibraryOptions, MediaLibraryPage, MediaUpdate } from "@clara/shared"
import { mediaCatalog, visibleMediaRecord, visibleMediaRecords } from "./media-catalog"
import { requestedMediaPrompt } from "./media-records"
import { SPEECH_RECIPE_MIME } from "@clara/shared/speech"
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
	assetFromRecord,
	assetFromVisibleRecord,
	deleteAsset,
	getAsset,
	getAssetPath,
	getAssetProvenance,
	getAssetWithSha256,
	validAssetFilename,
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
	const search = filenameSearch(options.search?.trim() ?? "")
	const tags = mediaLabels(options.tags, "tags").map(filenameSearch)
	const people = mediaLabels(options.people, "people").map(filenameSearch)
	const ranked = (asset: Asset): MediaLibraryItem => {
		if (!keywords.length) return asset
		const labels = new Set((asset.tags ?? []).map(filenameSearch))
		const matched_keywords = keywords.filter((keyword) => labels.has(keyword))
		return { ...asset, matched_keywords, match_count: matched_keywords.length }
	}
	const matches = (asset: Asset): boolean => {
		if (asset.mimeType === SPEECH_RECIPE_MIME) return false
		if (options.nsfw !== undefined && (asset.nsfw ?? false) !== options.nsfw) return false
		const assetTags = new Set((asset.tags ?? []).map(filenameSearch))
		const assetPeople = new Set((asset.people ?? []).map(filenameSearch))
		return (
			tags.every((tag) => assetTags.has(tag)) &&
			people.every((person) => assetPeople.has(person)) &&
			(!search ||
				[asset.filename, asset.description ?? "", ...(asset.people ?? []), ...(asset.tags ?? [])].some((text) =>
					filenameSearch(text).includes(search),
				)) &&
			(!keywords.length || keywords.some((keyword) => assetTags.has(keyword))) &&
			(!options.kind ||
				options.kind === "all" ||
				(options.kind === "other"
					? !/^(image|audio|video)\//i.test(asset.mimeType)
					: asset.mimeType.toLowerCase().startsWith(options.kind + "/"))) &&
			(options.source !== "generated" || ["tool", "generated", "breathing"].includes(asset.source ?? "")) &&
			(options.source !== "uploaded" || ["upload", "camera"].includes(asset.source ?? ""))
		)
	}
	const ordinary = visibleMediaRecords().map(assetFromVisibleRecord).filter(matches).map(ranked)
	const presets =
		(options.kind && options.kind !== "audio" && options.kind !== "all") || options.source === "uploaded"
			? []
			: await listBreathingMediaFiles()
	const breathing = presets.map(presetAsset).filter(matches).map(ranked)
	const items = [...ordinary, ...breathing].sort(
		(a, b) =>
			(b.match_count ?? 0) - (a.match_count ?? 0) ||
			(b.createdAt ?? 0) - (a.createdAt ?? 0) ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	)
	return {
		items: items.slice(offset, offset + limit),
		total: items.length,
		sizeBytes: items.reduce((total, item) => total + item.sizeBytes, 0),
	}
}

/** Vocabulary comes from owned media already bearing the requested tag. */
export async function getAvailableAssetTags(existingTag: string): Promise<string[]> {
	const filter = filenameSearch(existingTag.trim())
	const tags = new Set<string>()
	for (const { record } of visibleMediaRecords()) {
		if (record.mimeType === SPEECH_RECIPE_MIME) continue
		if (record.tags.some((tag) => filenameSearch(tag) === filter))
			for (const tag of record.tags) tags.add(filenameSearch(tag))
	}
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

/** The modal exposes the expression's prompts, without private session or job metadata. */
export async function getMediaLibraryDetails(id: string) {
	const media = await getMedia(id)
	if (!media) return null
	const provenance = id.startsWith(PRESET_PREFIX)
		? (await getBreathingMediaFile(id.slice(PRESET_PREFIX.length)))?.provenance
		: getAssetProvenance(id)
	const generationPrompt = typeof provenance?.prompt === "string" ? provenance.prompt : null
	const requestedPrompt = requestedMediaPrompt(provenance)
	return { ...media.asset, requestedPrompt, generationPrompt }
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
	if (Object.hasOwn(body, "nsfw")) {
		if (typeof body.nsfw !== "boolean") throw new Error("nsfw must be a boolean")
		update.nsfw = body.nsfw
	}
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
	if (!Object.keys(update).length) throw new Error("Provide filename, description, people, tags or nsfw")
	return update
}

export async function updateMedia(id: string, value: unknown): Promise<Asset | null> {
	const update = validMediaUpdate(value)
	if (!id.startsWith(PRESET_PREFIX)) {
		const visible = visibleMediaRecord(id)
		if (!visible) return null
		// The primary profile can classify a shared expression, without other write access.
		if (visible.shared) {
			if (Object.keys(update).length !== 1 || update.nsfw === undefined) return null
			const record = runWithUserContext(visible.owner, () => mediaCatalog().update(id, update))
			return record ? assetFromVisibleRecord({ ...visible, record }) : null
		}
		const record = mediaCatalog().update(id, update)
		return record ? assetFromRecord(record) : null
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
