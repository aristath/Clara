import type { ImagePart } from "@clara/shared"
import { clara } from "@/client"

export function MessageImages({ images }: { images: ImagePart[] }) {
	return (
		<div className="message-images">
			{images.map((image, index) => {
				const url = image.url ?? clara.assets.url(image.assetId)
				return (
					<div key={`${image.assetId}-${index}`}>
						<a href={url} target="_blank" rel="noreferrer" aria-label={`Open ${image.filename}`}>
							<img src={url} alt={image.alt ?? image.filename} />
						</a>
						<a href={url} download={image.filename}>
							Download {image.filename}
						</a>
					</div>
				)
			})}
		</div>
	)
}
