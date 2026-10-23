import { ChevronDown, LoaderCircle, Play, Square } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { clientId, type ToolCallPart } from "@clara/shared"
import { clara } from "../../../client"

export interface SfxSource {
	sequence: string
	duration?: string
}
export function sfxSource(call: ToolCallPart): SfxSource | null {
	if (call.shortcode?.name !== "sfx" || call.name !== "play_sfx") return null
	let args: unknown = call.args
	if (typeof args === "string") {
		try {
			args = JSON.parse(args)
		} catch {
			return null
		}
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) return null
	const value = args as Record<string, unknown>
	if (
		typeof value.sequence !== "string" ||
		!value.sequence.trim() ||
		(value.duration !== undefined && typeof value.duration !== "string")
	)
		return null
	return { sequence: value.sequence, ...(typeof value.duration === "string" ? { duration: value.duration } : {}) }
}
interface Playback {
	id: string
	controller: AbortController
	stopping: boolean
}

/** Explicit host replay of saved arguments; rendering history never starts playback. */
export function SfxPart({
	source,
	receipt,
	details,
	pending = false,
}: {
	source: SfxSource
	receipt: string
	details: string
	pending?: boolean
}) {
	const [mode, setMode] = useState<"idle" | "playing" | "stopping">("idle")
	const [loopId, setLoopId] = useState<string | null>(null)
	const [expanded, setExpanded] = useState(false)
	const [error, setError] = useState("")
	const active = useRef<Playback | null>(null)
	const mounted = useRef(true)
	const detailId = useId()
	useEffect(() => {
		mounted.current = true
		return () => {
			mounted.current = false
			const playback = active.current
			active.current = null
			if (playback) {
				playback.stopping = true
				playback.controller.abort()
				void clara.audio.stopSounds(playback.id).catch(() => undefined)
			}
		}
	}, [])
	useEffect(() => {
		if (!loopId) return
		const controller = new AbortController()
		let timer: ReturnType<typeof setTimeout> | undefined
		async function poll() {
			try {
				const { status } = await clara.audio.breathing(controller.signal)
				if (controller.signal.aborted) return
				if (!status.playing || status.playbackId !== loopId) {
					if (active.current?.id === loopId) active.current = null
					setMode("idle")
					setLoopId(null)
					return
				}
			} catch {
				/* Keep Stop available while the connection recovers. */
			}
			if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 750)
		}
		void poll()
		return () => {
			controller.abort()
			clearTimeout(timer)
		}
	}, [loopId])
	async function replay() {
		const playback: Playback = { id: clientId("sfx"), controller: new AbortController(), stopping: false }
		active.current = playback
		setError("")
		setMode("playing")
		let looping = false
		try {
			const result = await clara.audio.playSounds(source.sequence, undefined, {
				duration: source.duration,
				playbackId: playback.id,
				signal: playback.controller.signal,
			})
			if (!mounted.current || active.current !== playback || playback.stopping) return
			looping = result.looping === true && result.playbackId === playback.id
			if (looping) setLoopId(playback.id)
		} catch (cause) {
			if (mounted.current && !playback.stopping && !playback.controller.signal.aborted)
				setError(cause instanceof Error ? cause.message : String(cause))
		} finally {
			if (mounted.current && active.current === playback && !playback.stopping && !looping) {
				active.current = null
				setMode("idle")
			}
		}
	}
	async function stop() {
		const playback = active.current
		if (!playback) return
		playback.stopping = true
		setMode("stopping")
		setLoopId(null)
		setError("")
		try {
			await clara.audio.stopSounds(playback.id)
		} catch (cause) {
			if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause))
		} finally {
			playback.controller.abort()
			if (active.current === playback) active.current = null
			if (mounted.current) setMode("idle")
		}
	}
	const playing = mode !== "idle"
	return (
		<div className="sfx-part">
			<div className="sfx-action-row">
				<button
					type="button"
					className="sfx-play-button"
					onClick={() => {
						if (active.current) void stop()
						else void replay()
					}}
					disabled={mode === "stopping" || (pending && !playing)}
					aria-label={`${playing ? "Stop" : "Replay"} sound on Clara: ${source.sequence}`}
					aria-pressed={playing}
					title={
						pending && !playing
							? "Waiting for automatic playback"
							: `${playing ? "Stop" : "Play"} on Clara’s speakers`
					}
				>
					{mode === "stopping" ? (
						<LoaderCircle size={14} className="sfx-spinner" aria-hidden="true" />
					) : playing ? (
						<Square size={12} fill="currentColor" aria-hidden="true" />
					) : (
						<Play size={14} fill="currentColor" aria-hidden="true" />
					)}
					<span className="sfx-tag">{"<sfx>"}</span>
					<span className="sfx-sequence">{source.sequence}</span>
				</button>
				<button
					type="button"
					className="sfx-details-toggle"
					aria-label={`${expanded ? "Hide" : "Show"} sound details`}
					aria-expanded={expanded}
					aria-controls={detailId}
					onClick={() => setExpanded(!expanded)}
					title={receipt}
				>
					<ChevronDown size={15} aria-hidden="true" />
				</button>
			</div>
			<span className="sfx-receipt" aria-label="Original sound receipt" aria-live="polite">
				{receipt}
				{mode === "stopping" ? " · Stopping on Clara" : playing ? " · Playing on Clara" : ""}
			</span>
			{error && (
				<span className="sfx-error" role="alert">
					{error}
				</span>
			)}
			{expanded && (
				<pre className="structured-tool-code sfx-detail-code" id={detailId}>
					<code>{details}</code>
				</pre>
			)}
		</div>
	)
}
