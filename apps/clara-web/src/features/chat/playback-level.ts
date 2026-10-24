import { useAudioLevel } from "./audio-level"

interface BrowserMeter {
	analyser: AnalyserNode
	source: MediaElementAudioSourceNode
	samples: Float32Array<ArrayBuffer>
	connected: boolean
}
let context: AudioContext | null = null
const graphs = new WeakMap<HTMLMediaElement, BrowserMeter>()
const players = new Set<HTMLMediaElement>()
const streaming = new Set<{ analyser: AnalyserNode; samples: Float32Array<ArrayBuffer> }>()

export function registerStreamingAudio(analyser: AnalyserNode): () => void {
	const entry = { analyser, samples: new Float32Array(analyser.fftSize) }
	streaming.add(entry)
	return () => {
		streaming.delete(entry)
	}
}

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
	for (const entry of streaming) {
		entry.analyser.getFloatTimeDomainData(entry.samples)
		for (const sample of entry.samples) peak = Math.max(peak, Math.abs(sample))
	}
	for (const player of players) {
		if (player.paused || player.ended || player.muted || player.volume === 0) continue
		const graph = graphs.get(player)
		if (!graph) continue
		graph.analyser.getFloatTimeDomainData(graph.samples)
		for (const sample of graph.samples) peak = Math.max(peak, Math.abs(sample))
	}
	return Math.min(1, peak)
}

export function usePlaybackLevel(): { peak: number; available: boolean } {
	return useAudioLevel("/api/audio/level", browserPeak)
}
