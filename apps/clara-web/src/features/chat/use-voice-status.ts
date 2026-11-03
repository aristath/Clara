import { useEffect, useMemo, useState } from "react"
import type { VoiceListenerStatus } from "@clara/shared"
import { clara } from "@/client"

/** Read only ephemeral state for this foreground composer, never another client's microphone. */
export function useVoiceStatus(sessionId: string | null, clientId: string, enabled: boolean) {
	const scope = useMemo(() => ({ sessionId, clientId, enabled }), [sessionId, clientId, enabled])
	const [result, setResult] = useState<{ scope: typeof scope; status: VoiceListenerStatus | null } | null>(null)
	const snapshot = result?.scope === scope ? result.status : null
	useEffect(() => {
		if (!sessionId || !enabled) return
		let active = true
		let timer: ReturnType<typeof setTimeout>
		const poll = async () => {
			try {
				const status =
					document.visibilityState === "hidden" ? null : await clara.audio.voiceStatus(sessionId, clientId)
				if (active) setResult({ scope, status: document.visibilityState === "hidden" ? null : status })
			} catch {
				if (active) setResult({ scope, status: null })
			} finally {
				if (active) timer = setTimeout(() => void poll(), 250)
			}
		}
		const hide = () => {
			if (document.visibilityState === "hidden") setResult({ scope, status: null })
		}
		document.addEventListener("visibilitychange", hide)
		void poll()
		return () => {
			document.removeEventListener("visibilitychange", hide)
			active = false
			clearTimeout(timer)
		}
	}, [sessionId, clientId, enabled, scope])
	return enabled && snapshot?.owned && snapshot.sessionId === sessionId && snapshot.clientId === clientId
		? snapshot
		: null
}

export { voiceStatusLabel, voicePreview } from "./voice-status-label"
