import type { AudioPart } from "@clara/shared"
import { ActionIcon, Group, Text, Tooltip } from "@mantine/core"
import { FileText, Speaker, Square } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import { clara } from "../../../client"
import { registerPlaybackAudio } from "../playback-level"
import { SPEECH_RECIPE_MIME } from "@clara/shared/speech"
import { SpeechPlayer } from "./SpeechPlayer"
import { useSessions } from "../session-context"

export function MessageAudio({ part }: { part: AudioPart }) {
	const sessionId = useSessions().activeId ?? undefined
	const url = `/api/assets/${encodeURIComponent(part.assetId)}`
	const [playing, setPlaying] = useState(false)
	const [error, setError] = useState("")
	const [showTranscript, setShowTranscript] = useState(false)
	const transcriptId = useId()
	const player = useRef<HTMLAudioElement>(null)
	useEffect(() => {
		if (player.current) return registerPlaybackAudio(player.current)
	}, [])
	async function playOnClara() {
		setError("")
		setPlaying(true)
		try {
			await clara.audio.play(part.assetId, part.speech ? sessionId : undefined)
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err))
		} finally {
			setPlaying(false)
		}
	}
	const claraControl = (
		<Tooltip label={playing ? "Stop on Clara" : "Play on Clara"}>
			<ActionIcon
				size={32}
				variant={playing ? "light" : "subtle"}
				aria-label={playing ? "Stop on Clara" : "Play on Clara"}
				onClick={() => {
					if (playing) void clara.audio.stop().catch((err: Error) => setError(err.message))
					else void playOnClara()
				}}
			>
				{playing ? <Square size={17} /> : <Speaker size={17} />}
			</ActionIcon>
		</Tooltip>
	)
	const transcriptControl = part.transcript ? (
		<Tooltip label={showTranscript ? "Hide transcript" : "Show transcript"}>
			<ActionIcon
				size={32}
				variant={showTranscript ? "light" : "subtle"}
				aria-label={showTranscript ? "Hide transcript" : "Show transcript"}
				aria-expanded={showTranscript}
				aria-controls={transcriptId}
				onClick={() => setShowTranscript((shown) => !shown)}
			>
				<FileText size={17} />
			</ActionIcon>
		</Tooltip>
	) : undefined
	return (
		<div className="chat-message-audio">
			{part.mimeType === SPEECH_RECIPE_MIME ? (
				<SpeechPlayer
					assetId={part.assetId}
					sessionId={part.speech ? sessionId : undefined}
					claraControl={claraControl}
					transcriptControl={transcriptControl}
				/>
			) : (
				<>
					<audio ref={player} controls preload="metadata" aria-label={`Play ${part.filename}`} src={url} />
					<Group gap={6} wrap="nowrap">
						{claraControl}
						{transcriptControl}
					</Group>
				</>
			)}
			{error && (
				<Text role="alert" size="sm" c="red">
					{error}
				</Text>
			)}
			{part.mimeType !== SPEECH_RECIPE_MIME && (
				<div>
					<a href={url} download={part.filename}>
						{part.filename}
					</a>
				</div>
			)}
			{part.transcript && showTranscript && (
				<Text id={transcriptId} size="sm">
					{part.transcript}
				</Text>
			)}
		</div>
	)
}
