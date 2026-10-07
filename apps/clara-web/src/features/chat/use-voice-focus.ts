import { useEffect, useRef, useState } from "react"
import { clientId } from "@clara/shared"
import { clara } from "@/client"

/** Presence is ephemeral; hidden/unmounted chats never leave a background microphone running. */
export function useVoiceFocus(sessionId: string | null) {
	const [id] = useState(() => clientId("voice"))
	const sequence = useRef(0)
	const [pausedChats, setPausedChats] = useState(() => new Set<string>())
	const paused = !!sessionId && pausedChats.has(sessionId)
	useEffect(() => {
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
		paused,
		togglePaused: () => {
			if (!sessionId) return
			setPausedChats((previous) => {
				const next = new Set(previous)
				if (next.has(sessionId)) next.delete(sessionId)
				else next.add(sessionId)
				return next
			})
		},
	}
}
