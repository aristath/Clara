import type { ChatAttachmentPart } from "@clara/shared"
import { File, X } from "lucide-react"
import { clara } from "@/client"
import { IconButton, Text } from "@/ui"

export interface PendingAttachmentsProps {
	attachments: ChatAttachmentPart[]
	uploadError: string
	onRemove: (index: number) => void
}

/** Files staged for the next message, each removable before sending. */
export function PendingAttachments({ attachments, uploadError, onRemove }: PendingAttachmentsProps) {
	if (attachments.length === 0 && !uploadError) return null
	return (
		<div className="pending-attachments">
			{attachments.map((attachment, index) =>
				attachment.type === "image" ? (
					<div className="pending-attachment pending-attachment-image" key={`${attachment.assetId}-${index}`}>
						<img src={attachment.url ?? clara.assets.url(attachment.assetId)} alt={attachment.filename} />
						<IconButton aria-label="Remove image" size="sm" tone="danger" onClick={() => onRemove(index)}>
							<X size={12} />
						</IconButton>
					</div>
				) : (
					<div className="pending-attachment pending-attachment-file" key={`${attachment.uri}-${index}`}>
						<File size={18} aria-hidden="true" />
						<span>
							<strong>{attachment.label}</strong>
							<small>{attachmentDetail(attachment.mimeType, attachment.sizeBytes)}</small>
						</span>
						<IconButton
							aria-label={`Remove ${attachment.label}`}
							size="sm"
							tone="danger"
							onClick={() => onRemove(index)}
						>
							<X size={12} />
						</IconButton>
					</div>
				),
			)}
			{uploadError ? (
				<Text tone="danger" size="sm">
					{uploadError}
				</Text>
			) : null}
		</div>
	)
}

function attachmentDetail(mimeType?: string, sizeBytes?: number | null): string {
	return [mimeType, typeof sizeBytes === "number" ? formatBytes(sizeBytes) : ""].filter(Boolean).join(" · ")
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
