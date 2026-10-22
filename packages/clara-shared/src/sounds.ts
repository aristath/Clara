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

export type SoundStep = { type: "sound"; name: string } | { type: "pause"; milliseconds: number }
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
	if (!steps.some((step) => step.type === "sound")) throw new Error("A sequence must contain a sound.")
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
		if (options.includeDisabled !== true && !recording.enabled) continue
		const variants = sounds.get(recording.name) ?? []
		variants.push(recording)
		sounds.set(recording.name, variants)
	}
	const presets = new Map(
		catalog.presets
			.filter((preset) => options.includeDisabled === true || preset.enabled)
			.map((preset) => [preset.name, preset]),
	)
	const previous = new Map<string, number>()
	const expand = (text: string, parents: string[]): ResolvedSoundStep[] =>
		parseSoundSequence(text).flatMap((step): ResolvedSoundStep[] => {
			if (step.type === "pause") return [step]
			const preset = presets.get(step.name)
			if (preset && sounds.has(step.name))
				throw new Error(`Name is used by both a recording and a preset: ${step.name}`)
			if (preset) {
				if (parents.includes(step.name))
					throw new Error(`Circular preset: ${[...parents, step.name].join(" → ")}`)
				return expand(preset.sequence, [...parents, step.name])
			}
			const variants = sounds.get(step.name)
			if (!variants?.length) throw new Error(`Unknown or unavailable sound: ${step.name}`)
			let index = options.choose?.(variants.length, step.name) ?? 0
			if (!Number.isInteger(index) || index < 0 || index >= variants.length)
				throw new Error("Invalid sound selection")
			if (variants.length > 1 && previous.get(step.name) === index) index = (index + 1) % variants.length
			previous.set(step.name, index)
			return [{ type: "sound", name: step.name, recording: variants[index] }]
		})
	return expand(sequence, [])
}
