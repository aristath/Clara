import type { ImagePart } from "@clara/shared"
import { X } from "lucide-react"
import { clara } from "@/client"
import { IconButton, Text } from "@/ui"

export interface PendingImagesProps {
	images: ImagePart[]
	uploadError: string
	onRemove: (index: number) => void
}

/** Thumbnails of images staged for the next message, each removable. */
export function PendingImages({ images, uploadError, onRemove }: PendingImagesProps) {
	if (images.length === 0 && !uploadError) return null
	return (
		<div className="pending-images">
			{images.map((image, index) => (
				<div className="pending-image" key={`${image.assetId}-${index}`}>
					<img src={image.url ?? clara.assets.url(image.assetId)} alt={image.filename} />
					<IconButton aria-label="Remove image" size="sm" tone="danger" onClick={() => onRemove(index)}>
						<X size={12} />
					</IconButton>
				</div>
			))}
			{uploadError ? (
				<Text tone="danger" size="sm">
					{uploadError}
				</Text>
			) : null}
		</div>
	)
}
