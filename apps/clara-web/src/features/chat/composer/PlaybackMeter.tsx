import { usePlaybackLevel } from "../playback-level"
import { AudioLevelMeter } from "./AudioLevelMeter"

export function PlaybackMeter() {
	return <AudioLevelMeter direction="output" {...usePlaybackLevel()} />
}
