import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { live } from "@/live-client"

export interface ChatActivity {
	runId: string
	label: string
}

import { chatActivityLabel } from "./activity-label"
export { chatActivityLabel } from "./activity-label"

/** One live subscription; token events only re-render when the visible phase changes. */
export function useChatActivity(onMessageUpdated: (sessionId: string) => void) {
	const [activity, setActivity] = useState<Record<string, ChatActivity>>({})
	const callback = useRef(onMessageUpdated)
	useLayoutEffect(() => {
		callback.current = onMessageUpdated
	}, [onMessageUpdated])
	useEffect(() => {
		const unsubscribe = live.subscribeActivity((envelope) => {
			const { sessionId, runId } = envelope.event
			if (typeof sessionId !== "string") return
			if (
				["chat.started", "chat.message.updated", "chat.finished", "chat.failed", "chat.cancelled"].includes(
					envelope.type,
				)
			)
				callback.current(sessionId)
			const label = chatActivityLabel(envelope)
			if (label === null || typeof runId !== "string") return
			setActivity((current) =>
				current[sessionId]?.runId === runId && current[sessionId]?.label === label
					? current
					: { ...current, [sessionId]: { runId, label } },
			)
		})
		const reset = live.subscribeReset(() => setActivity({}))
		return () => {
			unsubscribe()
			reset()
		}
	}, [])
	return activity
}
