import type { ImagePart } from "@clara/shared"
import { clara } from "@/client"
import { ChatMediaPreview } from "./ChatMediaPreview"

export function MessageImages({ images }: { images: ImagePart[] }) {
	return (
		<div className="message-images">
			{images.map((image, index) => (
				<ChatMediaPreview key={`${image.assetId}-${index}`} assetId={image.assetId} filename={image.filename}>
					<img src={image.url ?? clara.assets.url(image.assetId)} alt={image.alt ?? image.filename} />
				</ChatMediaPreview>
			))}
		</div>
	)
}
