import { Camera, Image, Paperclip, Plus } from "lucide-react"
import { useId, useState, type ChangeEvent } from "react"
import { IconButton } from "@/ui"

export interface AssetMenuProps {
	disabled?: boolean
	onUpload: (files: FileList) => void
}

/**
 * The composer's "+" attachment menu. iOS Safari only opens a file picker when
 * the input is activated by a genuine user gesture — a scripted `input.click()`
 * from a menu handler is blocked. So each option is a native <label> tied to a
 * persistent, visually-hidden <input> (htmlFor), which works on iOS. The popover
 * is positioned with plain CSS above the button, so no JS anchoring is involved.
 */
export function AssetMenu({ disabled, onUpload }: AssetMenuProps) {
	const [open, setOpen] = useState(false)
	const base = useId()
	const cameraId = `${base}-camera`
	const photosId = `${base}-photos`
	const filesId = `${base}-files`

	function handleFiles(event: ChangeEvent<HTMLInputElement>) {
		const files = event.currentTarget.files
		if (files && files.length > 0) onUpload(files)
		event.currentTarget.value = ""
		setOpen(false)
	}

	return (
		<div className="asset-menu">
			<IconButton
				aria-label="Add attachment"
				variant="subtle"
				disabled={disabled}
				onClick={() => setOpen((value) => !value)}
			>
				<Plus size={20} />
			</IconButton>

			{open ? (
				<>
					<button type="button" className="asset-scrim" aria-label="Close" onClick={() => setOpen(false)} />
					<div className="asset-popover" role="menu">
						<label className="asset-option" htmlFor={cameraId}>
							<Camera size={18} />
							Camera
						</label>
						<label className="asset-option" htmlFor={photosId}>
							<Image size={18} />
							Photos
						</label>
						<label className="asset-option" htmlFor={filesId}>
							<Paperclip size={18} />
							Files
						</label>
					</div>
				</>
			) : null}

			{/* Persistent inputs (siblings of the labels, never unmounted on close). */}
			<input
				id={cameraId}
				className="hidden-input"
				type="file"
				accept="image/*"
				capture="environment"
				onChange={handleFiles}
			/>
			<input
				id={photosId}
				className="hidden-input"
				type="file"
				accept="image/*"
				multiple
				onChange={handleFiles}
			/>
			<input id={filesId} className="hidden-input" type="file" multiple onChange={handleFiles} />
		</div>
	)
}
