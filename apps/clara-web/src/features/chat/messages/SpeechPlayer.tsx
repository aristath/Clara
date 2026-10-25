import { ActionIcon, Group, Slider, Text, Tooltip } from "@mantine/core"
import { MonitorPlay, Square, Volume2, VolumeX } from "lucide-react"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { bufferedPcm } from "@clara/shared/speech"
import { apiUrl } from "../../../client"
import { registerStreamingAudio } from "../playback-level"

async function* readPcm(response: Response, signal: AbortSignal) {
	if (!response.ok) throw new Error(await response.text())
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Missing speech stream")
	const decoder = new TextDecoder()
	let pending = ""
	let completed = false
	let bytes = 0
	try {
		for (;;) {
			signal.throwIfAborted()
			const item = await reader.read()
			if (item.done) break
			pending += decoder.decode(item.value, { stream: true })
			let end: number
			while ((end = pending.indexOf("\n")) >= 0) {
				const event = JSON.parse(pending.slice(0, end)) as {
					type: string
					pcm?: string
					error?: string
					metadata?: { finish_reason?: string }
				}
				pending = pending.slice(end + 1)
				if (completed) throw new Error("Speech continued after completion")
				if (event.type === "error") throw new Error(event.error ?? "Speech failed")
				if (event.type === "done") {
					completed = true
					if (event.metadata?.finish_reason === "length")
						throw new Error("Speech reached its token limit and may be incomplete")
					continue
				}
				if (event.type !== "audio" || typeof event.pcm !== "string" || event.pcm.length > 65536)
					throw new Error("Invalid speech event")
				const binary = atob(event.pcm)
				if (binary.length % 2) throw new Error("Invalid PCM frame")
				bytes += binary.length
				yield Uint8Array.from(binary, (c) => c.charCodeAt(0))
			}
			if (pending.length > 65536) throw new Error("Speech event too large")
		}
		if (!completed || !bytes || pending.trim()) throw new Error("Speech stream ended without a completion receipt")
	} finally {
		await reader.cancel()
	}
}

/** Deliberate playback only. No metadata preload, whole-clip download or saved audio. */
export function SpeechPlayer({
	assetId,
	sessionId,
	claraControl,
	transcriptControl,
}: {
	assetId: string
	sessionId?: string
	claraControl?: ReactNode
	transcriptControl?: ReactNode
}) {
	const [playing, setPlaying] = useState(false)
	const [error, setError] = useState("")
	const [volume, setVolume] = useState(1)
	const controller = useRef<AbortController | null>(null)
	const gain = useRef<GainNode | null>(null)
	useEffect(() => () => controller.current?.abort(), [])
	async function play() {
		const current = new AbortController()
		controller.current = current
		setPlaying(true)
		setError("")
		let context: AudioContext
		try {
			context = new AudioContext({ sampleRate: 24000 })
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err))
			controller.current = null
			setPlaying(false)
			return
		}
		const output = context.createGain()
		output.gain.value = volume
		const analyser = context.createAnalyser()
		analyser.fftSize = 1024
		output.connect(analyser)
		analyser.connect(context.destination)
		const unregister = registerStreamingAudio(analyser)
		gain.current = output
		try {
			await context.resume()
			const response = await fetch(apiUrl(`/api/audio/speech/${encodeURIComponent(assetId)}`), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(sessionId ? { sessionId } : {}),
				credentials: "same-origin",
				signal: current.signal,
			})
			let next = context.currentTime
			for await (const pcm of bufferedPcm(readPcm(response, current.signal), current.signal)) {
				while (next - context.currentTime > 1.5) {
					await new Promise((resolve) => setTimeout(resolve, 25))
					current.signal.throwIfAborted()
				}
				const buffer = context.createBuffer(1, pcm.length / 2, 24000)
				const samples = buffer.getChannelData(0)
				const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
				for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768
				const source = context.createBufferSource()
				source.buffer = buffer
				source.connect(output)
				source.onended = () => source.disconnect()
				next = Math.max(next, context.currentTime + 0.03)
				source.start(next)
				next += buffer.duration
			}
			while (next > context.currentTime) {
				await new Promise((resolve) => setTimeout(resolve, 25))
				current.signal.throwIfAborted()
			}
		} catch (err) {
			if (!current.signal.aborted) setError(err instanceof Error ? err.message : String(err))
		} finally {
			current.abort()
			unregister()
			await context.close()
			gain.current = null
			controller.current = null
			setPlaying(false)
		}
	}
	return (
		<div>
			<Group gap={6} wrap="nowrap" className="speech-controls">
				<Tooltip label={playing ? "Stop on this device" : "Play on this device"}>
					<ActionIcon
						size={32}
						variant={playing ? "light" : "subtle"}
						aria-label={playing ? "Stop on this device" : "Play on this device"}
						onClick={() => {
							if (playing) controller.current?.abort()
							else void play()
						}}
					>
						{playing ? <Square size={17} /> : <MonitorPlay size={17} />}
					</ActionIcon>
				</Tooltip>
				{claraControl}
				<Group gap={8} wrap="nowrap" style={{ flexShrink: 0 }}>
					{volume === 0 ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
					<Slider
						thumbLabel="Speech volume"
						min={0}
						max={1}
						step={0.05}
						value={volume}
						onChange={(value) => {
							setVolume(value)
							if (gain.current) gain.current.gain.value = value
						}}
						w={88}
						size="xs"
						thumbSize={12}
						label={(value) => `${Math.round(value * 100)}%`}
					/>
				</Group>
				{transcriptControl}
			</Group>
			{error && (
				<Text role="alert" c="red" size="sm">
					{error}
				</Text>
			)}
		</div>
	)
}
