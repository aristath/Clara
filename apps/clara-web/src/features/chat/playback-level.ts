import { useEffect, useState } from "react"

interface BrowserMeter {
	analyser: AnalyserNode
	source: MediaElementAudioSourceNode
	samples: Float32Array<ArrayBuffer>
	connected: boolean
}
let context: AudioContext | null = null
const graphs = new WeakMap<HTMLMediaElement, BrowserMeter>()
const players = new Set<HTMLMediaElement>()

/** Called by attachment players; audio stays on the browser's normal destination. */
export function registerPlaybackAudio(player: HTMLMediaElement): () => void {
	players.add(player)
	const play = () => {
		if (typeof AudioContext === "undefined") return
		try {
			context ??= new AudioContext()
			if (!graphs.has(player)) {
				const source = context.createMediaElementSource(player)
				const analyser = context.createAnalyser()
				analyser.fftSize = 1024
				graphs.set(player, { source, analyser, samples: new Float32Array(analyser.fftSize), connected: false })
			}
			const graph = graphs.get(player)!
			if (!graph.connected) {
				graph.source.connect(graph.analyser)
				graph.analyser.connect(context.destination)
				graph.connected = true
			}
			void context.resume().catch(() => {
				/* Playback analysis is optional when the browser denies audio access. */
			})
		} catch {
			// Unsupported analysis must not prevent the native audio controls from working.
		}
	}
	player.addEventListener("play", play)
	const idle = () => {
		if (context && [...players].every((element) => element.paused || element.ended)) {
			void context.suspend().catch(() => {
				/* A closed browser audio context already needs no processing. */
			})
		}
	}
	player.addEventListener("pause", idle)
	player.addEventListener("ended", idle)
	return () => {
		players.delete(player)
		player.removeEventListener("play", play)
		player.removeEventListener("pause", idle)
		player.removeEventListener("ended", idle)
		const graph = graphs.get(player)
		graph?.source.disconnect()
		graph?.analyser.disconnect()
		if (graph) graph.connected = false
		idle()
	}
}

function browserPeak(): number {
	let peak = 0
	for (const player of players) {
		if (player.paused || player.ended || player.muted || player.volume === 0) continue
		const graph = graphs.get(player)
		if (!graph) continue
		graph.analyser.getFloatTimeDomainData(graph.samples)
		for (const sample of graph.samples) peak = Math.max(peak, Math.abs(sample))
	}
	return Math.min(1, peak)
}

/** Real peak levels, with quick attack and a short release for readable LEDs. */
export function usePlaybackLevel(): { peak: number; available: boolean } {
	const [level, setLevel] = useState({ peak: 0, available: true })
	useEffect(() => {
		if (typeof EventSource === "undefined") return
		let stream: EventSource | null = null
		let timer: ReturnType<typeof setInterval> | undefined
		let hostPeak = 0
		let lastEvent = 0
		let displayed = 0
		let available = true
		const tick = () => {
			const local = browserPeak()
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
			stream?.close()
			stream = null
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
			stream = new EventSource("/api/audio/level")
			stream.onmessage = (event: MessageEvent<string>) => {
				try {
					const data = JSON.parse(event.data) as { peak?: unknown; available?: unknown }
					if (typeof data.peak !== "number" || !Number.isFinite(data.peak)) return
					hostPeak = Math.min(1, Math.max(0, data.peak))
					available = data.available === true
					lastEvent = Date.now()
				} catch {
					// Ignore malformed frames; the next sample recovers the display.
				}
			}
			stream.onerror = () => {
				hostPeak = 0
				available = false
			}
			timer = setInterval(tick, 50)
		}
		document.addEventListener("visibilitychange", connect)
		connect()
		return () => {
			document.removeEventListener("visibilitychange", connect)
			disconnect()
		}
	}, [])
	return level
}
