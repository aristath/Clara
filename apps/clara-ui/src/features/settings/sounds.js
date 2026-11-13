import { parseSoundSequence } from "../../browser/index.js"
/** Read each token independently so one unfinished draft cannot hide other references. */
export function referencedSounds(presets) {
	const names = new Set()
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
export function filterSoundRecordings(catalog, filters) {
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
export function soundSequenceOptions(catalog, presetIndex) {
	const names = new Map()
	for (const item of [...catalog.recordings, ...catalog.presets.filter((_, index) => index !== presetIndex)]) {
		const details = "file" in item ? `${item.folder}/${item.file}` : "Preset",
			searchable = `${item.name} ${item.description} ${details}`,
			existing = names.get(item.name)
		if (existing) existing.search += ` ${searchable}`
		else names.set(item.name, { name: item.name, description: item.description || details, search: searchable })
	}
	return [...names.values()].sort((a, b) => a.name.localeCompare(b.name))
}
export function soundPreviewInput(catalog, recordingId, sequence) {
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
export function newSoundPreset(catalog) {
	const names = new Set([...catalog.presets, ...catalog.recordings].map((item) => item.name))
	let name = "new-preset",
		suffix = 1
	while (names.has(name)) name = `new-preset-${suffix++}`
	return { name, description: "", sequence: "", enabled: false, loop: false }
}
