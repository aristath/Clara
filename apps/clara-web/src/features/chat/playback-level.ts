import { useAudioLevel } from "./audio-level"
import { browserPeak } from "./playback-analysis"
export { registerPlaybackAudio, registerStreamingAudio } from "./playback-analysis"
export function usePlaybackLevel(): { peak: number; available: boolean } {
	return useAudioLevel("/api/audio/level", browserPeak)
}
