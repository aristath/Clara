import type { AudioPart } from "@clara/shared"

export function MessageAudio({ part }: { part: AudioPart }) {
	const url = `/api/assets/${encodeURIComponent(part.assetId)}`
	return (
		<div className="chat-message-audio">
			<audio controls preload="metadata" aria-label={`Play ${part.filename}`} src={url} />
			<div>
				<a href={url} download={part.filename}>
					{part.filename}
				</a>
			</div>
			{part.transcript && (
				<details>
					<summary>Transcript</summary>
					<p>{part.transcript}</p>
				</details>
			)}
		</div>
	)
}
