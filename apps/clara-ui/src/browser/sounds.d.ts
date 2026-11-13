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
	| {
			type: "sound"
			name: string
	  }
	| {
			type: "pause"
			milliseconds: number
	  }
	| {
			type: "oneOf"
			names: string[]
	  }
export declare function validateSoundName(name: string): string
export declare function parseSoundSequence(sequence: string): SoundStep[]
