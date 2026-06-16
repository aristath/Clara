import type { ImagePart } from "@clara/shared"
import { CircleStop, SendHorizontal } from "lucide-react"
import { useRef, type ChangeEvent, type FormEvent, type KeyboardEvent } from "react"
import { IconButton, Textarea } from "@/ui"
import { AssetMenu } from "./AssetMenu"
import { PendingImages } from "./PendingImages"

export interface ComposerProps {
	draft: string
	onDraftChange: (value: string) => void
	onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void
	onSubmit: () => void
	placeholder: string
	disabled: boolean
	canSend: boolean
	isRunning: boolean
	onStop: () => void
	uploading: boolean
	onUpload: (files: FileList) => void
	pendingImages: ImagePart[]
	uploadError: string
	onRemoveImage: (index: number) => void
}

/** The bottom input bar: attachments, message field, and send / stop. */
export function Composer({
	draft,
	onDraftChange,
	onKeyDown,
	onSubmit,
	placeholder,
	disabled,
	canSend,
	isRunning,
	onStop,
	uploading,
	onUpload,
	pendingImages,
	uploadError,
	onRemoveImage,
}: ComposerProps) {
	const cameraRef = useRef<HTMLInputElement>(null)
	const photosRef = useRef<HTMLInputElement>(null)
	const filesRef = useRef<HTMLInputElement>(null)

	function handleFiles(event: ChangeEvent<HTMLInputElement>) {
		const files = event.currentTarget.files
		if (files && files.length > 0) onUpload(files)
		event.currentTarget.value = ""
	}

	function handleSubmit(event: FormEvent) {
		event.preventDefault()
		onSubmit()
	}

	return (
		<form className="composer" onSubmit={handleSubmit}>
			<PendingImages images={pendingImages} uploadError={uploadError} onRemove={onRemoveImage} />
			<div className="composer-row">
				<AssetMenu
					disabled={disabled || uploading}
					onCamera={() => cameraRef.current?.click()}
					onPhotos={() => photosRef.current?.click()}
					onFiles={() => filesRef.current?.click()}
				/>
				<Textarea
					aria-label="Message"
					placeholder={placeholder}
					value={draft}
					onChange={onDraftChange}
					onKeyDown={onKeyDown}
					autosize
					minRows={1}
					maxRows={8}
					disabled={disabled}
					className="composer-input"
				/>
				{isRunning ? (
					<IconButton aria-label="Stop" tone="danger" variant="filled" onClick={onStop}>
						<CircleStop size={18} />
					</IconButton>
				) : (
					<IconButton aria-label="Send" variant="filled" type="submit" disabled={!canSend}>
						<SendHorizontal size={18} />
					</IconButton>
				)}
			</div>
			<input
				ref={cameraRef}
				className="hidden-input"
				type="file"
				accept="image/*"
				capture="environment"
				onChange={handleFiles}
			/>
			<input
				ref={photosRef}
				className="hidden-input"
				type="file"
				accept="image/*"
				multiple
				onChange={handleFiles}
			/>
			<input
				ref={filesRef}
				className="hidden-input"
				type="file"
				accept="image/*"
				multiple
				onChange={handleFiles}
			/>
		</form>
	)
}
