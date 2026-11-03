import { useEffect, useState, useSyncExternalStore } from "react"
import { clara } from "@/client"
import { createVoiceFocus } from "./voice-focus-controller"
import { readVoicePause, subscribeVoicePause } from "./voice-pause-storage"

/** Presence is ephemeral; hidden/unmounted clients release the selected listening chat. */
export function useVoiceFocus(sessionId: string | null) {
	const [focus] = useState(() => createVoiceFocus((...args) => clara.audio.focusVoice(...args)))
	const paused = useSyncExternalStore(
		subscribeVoicePause,
		() => readVoicePause(sessionId),
		() => false,
	)
	useEffect(() => {
		focus.start(sessionId)
		return () => focus.stop()
	}, [sessionId, focus])
	return { clientId: focus.clientId, sessionId, paused, togglePaused: () => focus.togglePaused() }
}
