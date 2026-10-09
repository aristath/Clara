import { readActivityStream } from "@clara/shared"
import { useEffect, useState } from "react"
import { clara } from "@/client"

/** Persisted presence plus live updates, with replay after a connection interruption. */
export function ClaraPresence() {
	const [text, setText] = useState("")
	useEffect(() => {
		const controller = new AbortController()
		let cursor = 0
		let updatedAt = -1
		let retryTimer: ReturnType<typeof setTimeout> | undefined
		const refresh = async () => {
			try {
				const status = await clara.status.get()
				if (!controller.signal.aborted && status.status.updatedAt >= updatedAt) {
					updatedAt = status.status.updatedAt
					setText(status.status.text)
				}
			} catch {
				/* Keep the last known presence while disconnected. */
			}
		}
		const connect = async () => {
			try {
				await refresh()
				const body = await clara.activity.openStream(cursor, controller.signal)
				await readActivityStream(
					body,
					(envelope) => {
						cursor = envelope.seq
						if (envelope.type === "status.updated") {
							const status = envelope.event.status as { text?: unknown; updatedAt?: unknown } | undefined
							if (
								typeof status?.text === "string" &&
								typeof status.updatedAt === "number" &&
								status.updatedAt >= updatedAt
							) {
								updatedAt = status.updatedAt
								setText(status.text)
							}
						}
					},
					{ isActive: () => !controller.signal.aborted },
				)
			} catch {
				/* Reconnect with the last received event cursor. */
			}
			if (!controller.signal.aborted) retryTimer = setTimeout(() => void connect(), 1_000)
		}
		void connect()
		return () => {
			controller.abort()
			clearTimeout(retryTimer)
		}
	}, [])
	return text ? (
		<span className="clara-presence" role="status" aria-label="Clara status" title={text}>
			{text}
		</span>
	) : null
}
