import type { AudioPart } from "@clara/shared"
import { Button, Text } from "@mantine/core"
import { useEffect, useRef, useState } from "react"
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
	return (
		<div className="chat-message-audio">
			{part.mimeType === SPEECH_RECIPE_MIME ? (
				<SpeechPlayer assetId={part.assetId} sessionId={part.speech ? sessionId : undefined} />
			) : (
				<audio ref={player} controls preload="metadata" aria-label={`Play ${part.filename}`} src={url} />
			)}
			<Text size="xs" c="dimmed">
				Player above uses this device. Play on Clara uses the output selected in Settings.
			</Text>
			<Button
				size="xs"
				variant="light"
				onClick={() => {
					if (playing) void clara.audio.stop().catch((err: Error) => setError(err.message))
					else void playOnClara()
				}}
			>
				{playing ? "Stop on Clara" : "Play on Clara"}
			</Button>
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
			{part.transcript && (
				<details>
					<summary>Transcript</summary>
					<p>{part.transcript}</p>
				</details>
			)}
		</div>
	)
}
