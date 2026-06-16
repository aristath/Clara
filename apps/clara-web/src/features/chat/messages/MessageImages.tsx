import type { ImagePart } from "@clara/shared"
import { clara } from "@/client"

export function MessageImages({ images }: { images: ImagePart[] }) {
	return (
		<div className="message-images">
			{images.map((image, index) => (
				<img
					key={`${image.assetId}-${index}`}
					src={image.url ?? clara.assets.url(image.assetId)}
					alt={image.filename}
				/>
			))}
		</div>
	)
}
