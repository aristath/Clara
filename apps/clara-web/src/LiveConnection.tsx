import { useEffect, useSyncExternalStore } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { live } from "./live-client"

/** Reconcile authoritative snapshots whenever delivery resumes or replay is unavailable. */
export function LiveRecovery() {
	const queryClient = useQueryClient()
	useEffect(
		() =>
			live.subscribeReset(() => {
				void queryClient.invalidateQueries()
			}),
		[queryClient],
	)
	return null
}
export function LiveConnectionStatus() {
	const status = useSyncExternalStore(live.subscribeStatus, live.getStatus)
	return status === "live" ? null : (
		<span
			className="clara-presence"
			role="status"
			aria-label="Live connection"
			title="Live updates disconnected; reconnecting automatically"
		>
			{status === "connecting" ? "Connecting…" : "Live updates disconnected; reconnecting…"}
		</span>
	)
}
