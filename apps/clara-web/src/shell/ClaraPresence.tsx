import { live } from "@/live-client"
import { useEffect, useState } from "react"
import { clara } from "@/client"

/** Persisted presence plus live updates, with replay after a connection interruption. */
export function ClaraPresence() {
	const [text, setText] = useState("")
	useEffect(() => {
		let stopped = false,
			updatedAt = -1,
			generation = 0
		const refresh = async () => {
			const request = ++generation
			try {
				const status = await clara.status.get()
				if (!stopped && request === generation && status.status.updatedAt >= updatedAt) {
					updatedAt = status.status.updatedAt
					setText(status.status.text)
				}
			} catch {
				/* Retain saved presence while reconnecting. */
			}
		}
		const unsubscribe = live.subscribeActivity((envelope) => {
			if (envelope.type !== "status.updated") return
			const status = envelope.event.status as { text?: unknown; updatedAt?: unknown } | undefined
			if (
				typeof status?.text === "string" &&
				typeof status.updatedAt === "number" &&
				status.updatedAt >= updatedAt
			) {
				updatedAt = status.updatedAt
				setText(status.text)
			}
		})
		const reset = live.subscribeReset(() => {
			updatedAt = -1
			void refresh()
		})
		void refresh()
		return () => {
			stopped = true
			generation++
			unsubscribe()
			reset()
		}
	}, [])
	return text ? (
		<span className="clara-presence" role="status" aria-label="Clara status" title={text}>
			{text}
		</span>
	) : null
}
