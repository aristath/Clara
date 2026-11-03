import { useEffect, useSyncExternalStore } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { queryKeys } from "./query-keys"
import { live } from "./live-client"

/** Reconcile authoritative snapshots whenever delivery resumes or replay is unavailable. */
export function LiveRecovery() {
	const queryClient = useQueryClient()
	useEffect(() => {
		const unsubscribe = live.subscribeActivity((event) => {
			if (event.type !== "chat.read-state.updated") return
			void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.all })
			if (typeof event.event.sessionId === "string")
				void queryClient.invalidateQueries({ queryKey: queryKeys.sessions.messages(event.event.sessionId) })
		})
		const reset = live.subscribeReset(() => {
			void queryClient.invalidateQueries()
		})
		return () => {
			unsubscribe()
			reset()
		}
	}, [queryClient])

	return null
}
export function LiveConnectionStatus() {
	const status = useSyncExternalStore(live.subscribeStatus, live.getStatus)
	return status === "live" ? null : (
		<span
			className="live-connection-status"
			role="status"
			aria-label="Live connection"
			title="Live updates disconnected; reconnecting automatically"
		>
			{status === "connecting" ? "Connecting…" : "Live updates disconnected; reconnecting…"}
		</span>
	)
}
