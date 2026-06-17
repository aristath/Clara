import { Camera, Image, Paperclip, Plus } from "lucide-react"
import { IconButton, Menu } from "@/ui"

export interface AssetMenuProps {
	disabled?: boolean
	onCamera: () => void
	onPhotos: () => void
	onFiles: () => void
}

/** The composer's "+" affordance: attach from camera, photo library, or files. */
export function AssetMenu({ disabled, onCamera, onPhotos, onFiles }: AssetMenuProps) {
	return (
		<Menu
			position="top-start"
			trigger={
				<IconButton aria-label="Add attachment" variant="subtle" disabled={disabled}>
					<Plus size={20} />
				</IconButton>
			}
			items={[
				{ key: "camera", label: "Camera", icon: <Camera size={16} />, onClick: onCamera },
				{ key: "photos", label: "Photos", icon: <Image size={16} />, onClick: onPhotos },
				{ key: "files", label: "Files", icon: <Paperclip size={16} />, onClick: onFiles },
			]}
		/>
	)
}
