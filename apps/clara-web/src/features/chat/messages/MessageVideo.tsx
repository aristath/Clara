import type { VideoPart } from "@clara/shared"

export function MessageVideo({ part }: { part: VideoPart }) {
	const url = `/api/assets/${encodeURIComponent(part.assetId)}`
	return (
		<div>
			<video
				controls
				playsInline
				preload="metadata"
				aria-label={part.alt ?? part.filename}
				src={url}
				style={{ maxWidth: "100%", maxHeight: 480 }}
			/>
			<div>
				<a href={url} download={part.filename}>
					{part.filename}
				</a>
			</div>
		</div>
	)
}
