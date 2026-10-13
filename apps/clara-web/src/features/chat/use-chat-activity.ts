import { readActivityStream, type ActivityEnvelope } from "@clara/shared"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { clara } from "@/client"

export interface ChatActivity {
	runId: string
	label: string
}

export function chatActivityLabel(envelope: ActivityEnvelope): string | null {
	const event = envelope.event
	if (envelope.type === "chat.started" || envelope.type === "llm.request.started") return "Preparing response..."
	if (envelope.type === "llm.first_token" || envelope.type === "llm.token")
		return event.channel === "reasoning" ? "Thinking..." : "Responding..."
	if (envelope.type === "tool.call.started" && typeof event.name === "string") return `Running ${event.name}...`
	if (envelope.type === "tool.call.finished" || envelope.type === "chat.compaction.completed")
		return "Preparing next step..."
	if (["chat.finished", "chat.failed", "chat.cancelled"].includes(envelope.type)) return ""
	return null
}

/** One live subscription; token events only re-render when the visible phase changes. */
export function useChatActivity(onMessageUpdated: (sessionId: string) => void) {
	const [activity, setActivity] = useState<Record<string, ChatActivity>>({})
	const callback = useRef(onMessageUpdated)
	useLayoutEffect(() => {
		callback.current = onMessageUpdated
	}, [onMessageUpdated])
	useEffect(() => {
		if (!clara.activity?.openStream) return
		const controller = new AbortController()
		let cursor = 0
		let retry: ReturnType<typeof setTimeout> | undefined
		async function connect() {
			try {
				const body = await clara.activity.openStream(cursor, controller.signal)
				await readActivityStream(
					body,
					(envelope) => {
						cursor = envelope.seq
						const { sessionId, runId } = envelope.event
						if (typeof sessionId !== "string") return
						if (envelope.type === "chat.message.updated") callback.current(sessionId)
						const label = chatActivityLabel(envelope)
						if (label === null || typeof runId !== "string") return
						setActivity((current) =>
							current[sessionId]?.runId === runId && current[sessionId]?.label === label
								? current
								: { ...current, [sessionId]: { runId, label } },
						)
					},
					{ isActive: () => !controller.signal.aborted },
				)
			} catch {
				// Keep stream/queue status usable while the activity connection recovers.
			}
			if (!controller.signal.aborted) retry = setTimeout(() => void connect(), 1000)
		}
		void connect()
		return () => {
			controller.abort()
			clearTimeout(retry)
		}
	}, [])
	return activity
}
