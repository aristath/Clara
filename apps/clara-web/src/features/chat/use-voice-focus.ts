import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { clientId } from "@clara/shared"
import { clara } from "@/client"
import { readVoicePause, subscribeVoicePause, toggleStoredVoicePause } from "./voice-pause-storage"

/** Presence is ephemeral; hidden/unmounted clients release the selected listening chat. */
export function useVoiceFocus(sessionId: string | null) {
	const [id] = useState(() => clientId("voice"))
	const sequence = useRef(0)
	const paused = useSyncExternalStore(
		subscribeVoicePause,
		() => readVoicePause(sessionId),
		() => false,
	)
	useEffect(() => {
		if (!sessionId) return
		const client = id
		const release = () => {
			void clara.audio.focusVoice(client, null, ++sequence.current).catch(() => undefined)
		}
		const renew = (claim = false) => {
			if (document.visibilityState === "hidden" || !sessionId) {
				release()
				return
			}
			void clara.audio.focusVoice(client, sessionId, ++sequence.current, claim, paused).catch(() => undefined)
		}
		const activate = () => renew(true)
		const visibility = () => (document.visibilityState === "hidden" ? release() : activate())
		activate()
		const heartbeat = setInterval(() => renew(), 5000)
		document.addEventListener("visibilitychange", visibility)
		window.addEventListener("focus", activate)
		window.addEventListener("pagehide", release)
		return () => {
			clearInterval(heartbeat)
			document.removeEventListener("visibilitychange", visibility)
			window.removeEventListener("focus", activate)
			window.removeEventListener("pagehide", release)
			release()
		}
	}, [sessionId, id, paused])
	return {
		clientId: id,
		sessionId,
		paused,
		togglePaused: () => {
			if (!sessionId) return
			toggleStoredVoicePause(sessionId)
		},
	}
}
