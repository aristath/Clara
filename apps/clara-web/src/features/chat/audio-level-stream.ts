import { live } from "@/live-client"
export const audioLevelBands = [-54, -42, -34, -28, -22, -16, -12, -8, -4, -1]
export interface AudioLevel {
	peak: number
	available: boolean
}
export function observeAudioLevel(
	channel: "input" | "output",
	listener: (level: AudioLevel) => void,
	localPeak?: () => number,
) {
	let level: AudioLevel = { peak: 0, available: false }
	listener(level)
	const emit = (next: AudioLevel | ((previous: AudioLevel) => AudioLevel)) => {
		const value = typeof next === "function" ? next(level) : next
		if (level.peak !== value.peak || level.available !== value.available) {
			level = value
			listener(level)
		}
	}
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
		emit((previous) =>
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
			emit({ peak: 0, available })
			return
		}
		unsubscribe = live.subscribeLevel(channel, (data) => {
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
}
