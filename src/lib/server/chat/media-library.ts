import { join } from "node:path"
import { runWithUserContext } from "../core/users"
import type { Asset, MediaLibraryOptions, MediaLibraryPage, MediaUpdate } from "@clara/shared"
import { visibleMediaRecord, mediaScope } from "./media-catalog"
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
import { deleteAsset } from "./assets"

import { mediaQuery } from "./media-engine"

const PRESET_PREFIX = "breathing:"

function presetAsset(preset: BreathingMediaFile): Asset {
	return mediaQuery({ op: "preset-asset", preset })
}

export async function listMedia(options: MediaLibraryOptions): Promise<MediaLibraryPage> {
	const presets =
		(options.kind && options.kind !== "audio" && options.kind !== "all") || options.source === "uploaded"
			? []
			: await listBreathingMediaFiles()
	return mediaQuery({ op: "library-page", ...mediaScope(true), options, presetFiles: presets })
}

export async function getAvailableAssetTags(existingTag: string): Promise<string[]> {
	return mediaQuery({ op: "tags", ...mediaScope(true), tag: existingTag, presets: await listBreathingMediaFiles() })
}

export async function getMedia(id: string): Promise<{ asset: Asset; path: string } | null> {
	if (id.startsWith(PRESET_PREFIX)) {
		const saved = await getBreathingMediaFile(id.slice(PRESET_PREFIX.length))
		return saved ? { asset: presetAsset(saved), path: join(breathingPresetDir(), saved.filename) } : null
	}
	return mediaQuery({ op: "asset-file", ...mediaScope(), id })
}

export async function getMediaDetails(id: string) {
	if (!id.startsWith(PRESET_PREFIX)) return mediaQuery({ op: "asset-details", ...mediaScope(), id })
	const preset = await getBreathingMediaFile(id.slice(PRESET_PREFIX.length))
	return preset
		? mediaQuery({ op: "preset-details", preset, path: join(breathingPresetDir(), preset.filename) })
		: null
}

/** Public generation details, without private session or job metadata. */
export async function getMediaLibraryDetails(id: string) {
	if (!id.startsWith(PRESET_PREFIX)) return mediaQuery({ op: "library-details", ...mediaScope(), id })
	const preset = await getBreathingMediaFile(id.slice(PRESET_PREFIX.length))
	return preset ? mediaQuery({ op: "preset-library-details", preset }) : null
}

/** Shared label validation for metadata and exact-match filters. */
export function mediaLabels(value: unknown, field: string): string[] {
	if (value === undefined) return []
	if (value === null) throw new Error(`${field} must be an array of nonempty strings`)
	return mediaQuery({ op: "labels", value, field })
}

/** Validate the whole patch before writing; omitted fields are preserved. */
export function validMediaUpdate(value: unknown): MediaUpdate {
	return mediaQuery({ op: "validate-update", value })
}

export async function updateMedia(id: string, value: unknown): Promise<Asset | null> {
	const update = validMediaUpdate(value)
	if (!id.startsWith(PRESET_PREFIX)) {
		return mediaQuery({ op: "asset-update", ...mediaScope(), id, value: update })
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
	if (!id.startsWith(PRESET_PREFIX)) {
		if (await deleteAsset(id)) return true
		const visible = visibleMediaRecord(id)
		return visible?.shared ? runWithUserContext(visible.owner, () => deleteAsset(id)) : false
	}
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
