import { useEffect, useState } from "react"
import { observeAudioLevel } from "./audio-level-stream"
/** Real peak levels, with quick attack and a short release for readable LEDs. */
export function useAudioLevel(endpoint: string, localPeak?: () => number): { peak: number; available: boolean } {
	const [level, setLevel] = useState({ peak: 0, available: false })
	useEffect(
		() => observeAudioLevel(endpoint.endsWith("input-level") ? "input" : "output", setLevel, localPeak),
		[endpoint, localPeak],
	)
	return level
}
