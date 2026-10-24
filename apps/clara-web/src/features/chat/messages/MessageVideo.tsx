import type { VideoPart } from "@clara/shared"
import { clara } from "@/client"
import { ChatMediaPreview } from "./ChatMediaPreview"

export function MessageVideo({ part }: { part: VideoPart }) {
	return (
		<ChatMediaPreview assetId={part.assetId} filename={part.filename}>
			<video
				muted
				playsInline
				preload="metadata"
				aria-label={part.alt ?? part.filename}
				src={clara.assets.url(part.assetId)}
				style={{ maxWidth: "100%", maxHeight: 480 }}
			/>
		</ChatMediaPreview>
	)
}
