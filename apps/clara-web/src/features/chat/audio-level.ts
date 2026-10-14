import { live } from "@/live-client"
import { useEffect, useState } from "react"

/** Real peak levels, with quick attack and a short release for readable LEDs. */
export function useAudioLevel(endpoint: string, localPeak?: () => number): { peak: number; available: boolean } {
	const [level, setLevel] = useState({ peak: 0, available: false })
	useEffect(() => {
		let unsubscribe: (() => void) | undefined
		let timer: ReturnType<typeof setInterval> | undefined
		let hostPeak = 0
		let lastEvent = 0
		let displayed = 0
		let available = false
		const tick = () => {
			const local = localPeak?.() ?? 0
			if (Date.now() - lastEvent >= 1000) available = false
			const peak = Math.max(Date.now() - lastEvent < 1000 ? hostPeak : 0, local)
			displayed = Math.max(peak, displayed * 0.65)
			if (displayed < 0.0005) displayed = 0
			setLevel((previous) =>
				previous.peak === displayed && previous.available === available
					? previous
					: { peak: displayed, available: available || local > 0 },
			)
		}
		const disconnect = () => {
			unsubscribe?.()
			unsubscribe = undefined
			if (timer) clearInterval(timer)
			timer = undefined
			hostPeak = displayed = 0
		}
		const connect = () => {
			disconnect()
			if (document.visibilityState === "hidden") {
				setLevel({ peak: 0, available })
				return
			}
			unsubscribe = live.subscribeLevel(endpoint.endsWith("input-level") ? "input" : "output", (data) => {
				if (!Number.isFinite(data.peak)) return
				hostPeak = Math.min(1, Math.max(0, data.peak))
				available = data.available
				lastEvent = Date.now()
			})
			timer = setInterval(tick, 50)
		}
		document.addEventListener("visibilitychange", connect)
		connect()
		return () => {
			document.removeEventListener("visibilitychange", connect)
			disconnect()
		}
	}, [endpoint, localPeak])
	return level
}
