import type { ChatAttachmentPart, VoiceListenerStatus } from "@clara/shared"
import { CircleStop, SendHorizontal, Mic, MicOff } from "lucide-react"
import { type FormEvent, type KeyboardEvent } from "react"
import { IconButton, Textarea } from "@/ui"
import { AssetMenu } from "./AssetMenu"
import { PendingAttachments } from "./PendingAttachments"
import { PlaybackMeter } from "./PlaybackMeter"
import { InputMeter } from "./InputMeter"
import { voicePreview, voiceStatusLabel } from "../use-voice-status"

export interface ComposerProps {
	voiceStatus?: VoiceListenerStatus | null
	voicePaused?: boolean
	onVoiceToggle?: () => void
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
	voiceStatus = null,
	voicePaused = false,
	onVoiceToggle,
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
	const voiceLabel = voiceStatusLabel(voiceStatus)
	const partial = voicePreview(voiceStatus)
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
				<div className="composer-audio-meters">
					<PlaybackMeter />
					<InputMeter />
				</div>
				<AssetMenu disabled={disabled || uploading} onUpload={onUpload} />
				<div className="composer-input">
					{voiceLabel && (
						<div role="status">
							<button
								type="button"
								className="composer-voice-status"
								aria-label={voicePaused ? "Resume listening" : "Pause listening"}
								title={voicePaused ? "Resume listening" : "Pause listening"}
								onClick={onVoiceToggle}
								disabled={!onVoiceToggle}
							>
								{voiceStatus?.phase === "paused" || voiceStatus?.error ? (
									<MicOff size={14} />
								) : (
									<Mic size={14} />
								)}
								<span>{voiceLabel}</span>
							</button>
						</div>
					)}
					{partial && (
						<output
							className="composer-voice-transcript"
							aria-label="Live voice transcript"
							aria-live="polite"
						>
							{partial}
						</output>
					)}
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
					/>
				</div>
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
