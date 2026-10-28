export interface AudioTranscript {
	transcript: string
	language: string | null
	durationMs: number
	transcriptionModel: string
	transcriptionStatus: "complete" | "no_speech"
	segments: { startMs: number; endMs: number; text: string }[]
}
