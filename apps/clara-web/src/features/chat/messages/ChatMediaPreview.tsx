import { useState, type ReactNode } from "react"
import { MediaAssetDialogs } from "@/features/media/MediaAssetDialogs"

/** Chat thumbnails open the library viewer without selecting or editing the message. */
export function ChatMediaPreview({
	assetId,
	filename,
	children,
}: {
	assetId: string
	filename: string
	children: ReactNode
}) {
	const [opened, setOpened] = useState(false)
	return (
		<>
			<button
				type="button"
				className="chat-media-preview"
				aria-label={`Preview ${filename}`}
				onClick={(event) => {
					event.preventDefault()
					event.stopPropagation()
					setOpened(true)
				}}
			>
				{children}
			</button>
			{opened && (
				<MediaAssetDialogs selection={{ id: assetId, action: "preview" }} onClose={() => setOpened(false)} />
			)}
		</>
	)
}

/** Only local library references can supply library metadata and actions. */
export function chatMediaId(url: string): string | null {
	try {
		const parsed = new URL(url, window.location.origin)
		if (parsed.origin !== window.location.origin) return null
		const match = /^\/api\/(?:assets|media)\/([^/]+)$/.exec(parsed.pathname)
		return match ? decodeURIComponent(match[1]) : null
	} catch {
		return null
	}
}
