/** Whole recordings and reusable sequences share the same callable vocabulary. */
export interface SoundLabel {
	name: string
	description: string
	performer: string
	enabled: boolean
}

export interface SoundRecording extends SoundLabel {
	id: string
	file: string
	folder: string
}

export interface SoundPreset {
	name: string
	description: string
	sequence: string
	enabled: boolean
	/** Missing on older catalogs; those presets are one-shot. */
	loop?: boolean
}

export interface SoundCatalog {
	revision: string
	recordings: SoundRecording[]
	presets: SoundPreset[]
}

export interface SoundTimelineStep {
	type: "sound" | "pause"
	name: string
	startSeconds: number
	endSeconds: number
	recordingId?: string
}

export interface SoundPreview {
	audioBase64: string
	durationSeconds: number
	steps: SoundTimelineStep[]
}

export type SoundStep =
	| { type: "sound"; name: string }
	| { type: "pause"; milliseconds: number }
	| { type: "oneOf"; names: string[] }
export type ResolvedSoundStep =
	| { type: "sound"; name: string; recording: SoundRecording }
	| { type: "pause"; milliseconds: number }

export function validateSoundName(name: string): string {
	if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || name.startsWith("pause-"))
		throw new Error("Sound names must use lowercase letters, numbers and hyphens, and cannot start with pause-.")
	return name
}

export function parseSoundSequence(sequence: string): SoundStep[] {
	if (typeof sequence !== "string" || !sequence.trim()) throw new Error("Enter at least one sound.")
	const steps: SoundStep[] = sequence
		.trim()
		.split(/\s+/)
		.map((token) => {
			const choice = /^oneOf\(([^()]*)\)$/.exec(token)
			if (choice) {
				const names = choice[1].split(",").map(validateSoundName)
				if (new Set(names).size < 2 || new Set(names).size !== names.length)
					throw new Error("oneOf needs at least two different sound or preset names.")
				return { type: "oneOf", names }
			}
			const pause = /^pause-(\d+(?:\.\d+)?)(ms|s)$/.exec(token)
			if (pause) {
				const milliseconds = Number(pause[1]) * (pause[2] === "s" ? 1000 : 1)
				if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
					throw new Error(`Invalid pause: ${token}. Use whole milliseconds or seconds, such as pause-500ms.`)
				return { type: "pause", milliseconds }
			}
			if (token.startsWith("pause-")) throw new Error(`Invalid pause: ${token}. Use pause-1s or pause-500ms.`)
			return { type: "sound", name: validateSoundName(token) }
		})
	if (!steps.some((step) => step.type !== "pause")) throw new Error("A sequence must contain a sound.")
	return steps
}

/** Resolve everything before playback; repeated names and pauses retain their order. */
export function resolveSoundSequence(
	sequence: string,
	catalog: Pick<SoundCatalog, "recordings" | "presets">,
	options: { includeDisabled?: boolean; choose?: (count: number, name: string) => number } = {},
): ResolvedSoundStep[] {
	const sounds = new Map<string, SoundRecording[]>()
	for (const recording of catalog.recordings) {
		const variants = sounds.get(recording.name) ?? []
		variants.push(recording)
		sounds.set(recording.name, variants)
	}
	const presets = new Map(catalog.presets.map((preset) => [preset.name, preset]))
	const parsedPresets = new Map<string, SoundStep[]>()
	const validated = new Set<string>()
	const validateName = (name: string, parents: string[]): void => {
		const preset = presets.get(name)
		if (preset && sounds.has(name)) throw new Error(`Name is used by both a recording and a preset: ${name}`)
		// Availability controls direct calls; a published preset owns its private dependencies.
		if (
			options.includeDisabled !== true &&
			parents.length === 0 &&
			!(preset?.enabled || sounds.get(name)?.some((recording) => recording.enabled))
		)
			throw new Error(`Unknown or unavailable sound: ${name}`)
		if (preset) {
			if (parents.includes(name)) throw new Error(`Circular preset: ${[...parents, name].join(" → ")}`)
			if (validated.has(name)) return
			const steps = parseSoundSequence(preset.sequence)
			parsedPresets.set(name, steps)
			validateSteps(steps, [...parents, name])
			validated.add(name)
		} else if (!sounds.has(name)) throw new Error(`Unknown or unavailable sound: ${name}`)
	}
	const validateSteps = (steps: SoundStep[], parents: string[]): void => {
		for (const step of steps) {
			if (step.type === "sound") validateName(step.name, parents)
			else if (step.type === "oneOf") for (const name of step.names) validateName(name, parents)
		}
	}
	const steps = parseSoundSequence(sequence)
	// Check every alternative before making any random selections, including nested preset branches.
	validateSteps(steps, [])
	const select = (count: number, name: string): number => {
		const index = options.choose?.(count, name) ?? 0
		if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("Invalid sound selection")
		return index
	}
	const previous = new Map<string, string>()
	const expand = (steps: SoundStep[], nested = false): ResolvedSoundStep[] =>
		steps.flatMap((step): ResolvedSoundStep[] => {
			if (step.type === "pause") return [step]
			const name =
				step.type === "oneOf"
					? step.names[select(step.names.length, `oneOf(${step.names.join(",")})`)]
					: step.name
			const presetSteps = parsedPresets.get(name)
			if (presetSteps) return expand(presetSteps, true)
			const variants = sounds
				.get(name)!
				.filter((recording) => nested || options.includeDisabled === true || recording.enabled)
			let index = select(variants.length, name)
			if (variants.length > 1 && previous.get(name) === variants[index].id) index = (index + 1) % variants.length
			previous.set(name, variants[index].id)
			return [{ type: "sound", name, recording: variants[index] }]
		})
	return expand(steps)
}
