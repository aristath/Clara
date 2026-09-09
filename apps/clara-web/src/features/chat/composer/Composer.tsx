import type { ChatAttachmentPart } from "@clara/shared"
import { CircleStop, SendHorizontal } from "lucide-react"
import { type FormEvent, type KeyboardEvent } from "react"
import { IconButton, Textarea } from "@/ui"
import { AssetMenu } from "./AssetMenu"
import { PendingAttachments } from "./PendingAttachments"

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
	onUpload: (files: File[]) => void
	pendingAttachments: ChatAttachmentPart[]
	uploadError: string
	onRemoveAttachment: (index: number) => void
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
	pendingAttachments,
	uploadError,
	onRemoveAttachment,
}: ComposerProps) {
	function handleSubmit(event: FormEvent) {
		event.preventDefault()
		onSubmit()
	}

	return (
		<form className="composer" onSubmit={handleSubmit}>
			<PendingAttachments
				attachments={pendingAttachments}
				uploadError={uploadError}
				onRemove={onRemoveAttachment}
			/>
			<div className="composer-row">
				<AssetMenu disabled={disabled || uploading} onUpload={onUpload} />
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
				{/* While a run is active, Send stays available (it queues a steer) and
				    Stop sits next to it for a full cancellation. */}
				<IconButton aria-label="Send" variant="filled" type="submit" disabled={!canSend}>
					<SendHorizontal size={18} />
				</IconButton>
				{isRunning ? (
					<IconButton aria-label="Stop" tone="danger" variant="filled" onClick={onStop}>
						<CircleStop size={18} />
					</IconButton>
				) : null}
			</div>
		</form>
	)
}
