import { parseSoundSequence, type SoundCatalog, type SoundPreset } from "@clara/shared"
/** Read each token independently so one unfinished draft cannot hide other references. */
export function referencedSounds(presets: SoundPreset[]) {
	const names = new Set<string>()
	for (const preset of presets)
		for (const token of preset.sequence.trim().split(/\s+/)) {
			try {
				for (const step of parseSoundSequence(token)) {
					if (step.type === "sound") names.add(step.name)
					else if (step.type === "oneOf") for (const name of step.names) names.add(name)
				}
			} catch {
				/* unfinished tokens do not reference recordings */
			}
		}
	return names
}
export function filterSoundRecordings(
	catalog: SoundCatalog,
	filters: {
		folder?: string | null
		performer?: string | null
		onlyUnavailable?: boolean
		onlyUnused?: boolean
		search: string
	},
) {
	const used = referencedSounds(catalog.presets)
	return catalog.recordings.filter(
		(item) =>
			(!filters.folder || item.folder === filters.folder) &&
			(!filters.performer || item.performer === filters.performer) &&
			(!filters.onlyUnavailable || !item.enabled) &&
			(!filters.onlyUnused || !used.has(item.name)) &&
			`${item.file} ${item.name} ${item.description}`.toLowerCase().includes(filters.search.toLowerCase()),
	)
}
export function soundSequenceOptions(catalog: SoundCatalog, presetIndex: number) {
	const names = new Map<string, { name: string; description: string; search: string }>()
	for (const item of [...catalog.recordings, ...catalog.presets.filter((_, index) => index !== presetIndex)]) {
		const details = "file" in item ? `${item.folder}/${item.file}` : "Preset",
			searchable = `${item.name} ${item.description} ${details}`,
			existing = names.get(item.name)
		if (existing) existing.search += ` ${searchable}`
		else names.set(item.name, { name: item.name, description: item.description || details, search: searchable })
	}
	return [...names.values()].sort((a, b) => a.name.localeCompare(b.name))
}
export function soundPreviewInput(catalog: SoundCatalog, recordingId: string | null, sequence: string) {
	const selected = catalog.recordings.find((item) => item.id === recordingId)
	if (!selected) return { sequence, catalog }
	let name = "preview-recording"
	while (catalog.recordings.some((item) => item.name === name)) name += "-take"
	return {
		sequence: name,
		catalog: {
			...catalog,
			recordings: catalog.recordings.map((item) => (item.id === selected.id ? { ...item, name } : item)),
			presets: [],
		},
	}
}
export function newSoundPreset(catalog: SoundCatalog): SoundPreset {
	const names = new Set([...catalog.presets, ...catalog.recordings].map((item) => item.name))
	let name = "new-preset",
		suffix = 1
	while (names.has(name)) name = `new-preset-${suffix++}`
	return { name, description: "", sequence: "", enabled: false, loop: false }
}

/** Compare editable values after the existing Go catalog publisher's normalization. */
export function soundCatalogMatchesInput(record: SoundCatalog, input: SoundCatalog): boolean {
	const normalized = (catalog: SoundCatalog) => ({
		recordings: catalog.recordings
			.map((item) => ({
				id: item.id,
				name: item.name.trim(),
				description: item.description.trim(),
				performer: item.performer.trim(),
				enabled: item.enabled,
			}))
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
		presets: catalog.presets.map((item) => ({
			name: item.name.trim(),
			description: item.description.trim(),
			sequence: item.sequence.trim(),
			enabled: item.enabled,
			loop: item.loop === true,
		})),
	})
	return JSON.stringify(normalized(record)) === JSON.stringify(normalized(input))
}
