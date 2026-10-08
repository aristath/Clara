import { useAudioLevel } from "../audio-level"
import { AudioLevelMeter } from "./AudioLevelMeter"

export function InputMeter() {
	return <AudioLevelMeter direction="input" {...useAudioLevel("/api/audio/input-level")} />
}
