import { shortcodeReceipt } from "@clara/shared"
import {
	displayText,
	normalizeContent,
	normalizeDisplayContent,
	type ImagePart,
	type MessagePart,
	type LocalChatMessage,
	type ReactionType,
	type AssistantTextEdit,
} from "@clara/shared"
import { Check, Pencil, Undo2 } from "lucide-react"
import { useMemo, type ReactElement } from "react"
import { Button, IconButton, Spinner, Text, Textarea } from "@/ui"
import { ExternalContextParts } from "./ExternalContextParts"
import { MessageProse } from "./MessageProse"
import { MessageImages } from "./MessageImages"
import { ReactionRow } from "./ReactionRow"
import { MessagePartView } from "./MessagePartView"
import type { ActivityGroup, ProsePart } from "./activity-groups"
import { AssistantMessageEditor } from "./AssistantMessageEditor"

export interface MessageRowProps {
	displayParts?: ProsePart[]
	renderActivity?: (group: ActivityGroup) => ReactElement
	activityOnly?: boolean
	message: LocalChatMessage
	streaming: boolean
	/** True while this steer row waits to be delivered at a step boundary. */
	queued: boolean
	sending?: boolean
	editing: boolean
	historyEditBusy?: boolean
	editable: boolean
	editContent: string
	reaction?: ReactionType
	onEditContentChange: (value: string) => void
	onStartEdit: () => void
	onSaveEdit: () => void
	onSaveAssistantEdit?: (edits: AssistantTextEdit[]) => void
	onRevert: () => void
	onCancelEdit: () => void
	onReact: (type: ReactionType) => void
}

/** A single chat message: a right-aligned user bubble, or Clara's plain reply. */
export function MessageRow({
	displayParts,
	renderActivity,
	activityOnly = false,
	message,
	streaming,
	queued,
	sending = false,
	editing,
	historyEditBusy = false,
	editable,
	editContent,
	reaction,
	onEditContentChange,
	onStartEdit,
	onSaveEdit,
	onSaveAssistantEdit,
	onRevert,
	onCancelEdit,
	onReact,
}: MessageRowProps) {
	const content = useMemo(
		() =>
			message.role === "assistant" ? normalizeDisplayContent(message.content) : normalizeContent(message.content),
		[message.content, message.role],
	)
	const text = useMemo(() => displayText(content), [content])
	// Receipts belong to their call, so they do not interrupt inline prose.
	const visibleParts = content.parts.reduce<MessagePart[]>((visible, part) => {
		if (part.type === "tool_result") {
			const receipt = shortcodeReceipt(part, content.parts)
			if (receipt && content.parts.some((call) => call.type === "tool_call" && call.id === receipt.callId))
				return visible
		}
		const previous = visible.at(-1)
		if (previous?.type === "text" && part.type === "text")
			visible[visible.length - 1] = { type: "text", text: previous.text + part.text }
		else visible.push(part)
		return visible
	}, [])
	const images = content.parts.filter((part): part is ImagePart => part.type === "image")
	const hasExternalContext = content.parts.some((part) => part.type === "external_context")
	const userEditable = editable && message.role === "user"

	if (message.role === "assistant" && editing && onSaveAssistantEdit) {
		return (
			<AssistantMessageEditor
				message={message}
				busy={historyEditBusy}
				onSave={onSaveAssistantEdit}
				onCancel={onCancelEdit}
			/>
		)
	}

	if (message.role === "user" && editing) {
		return (
			<div className="chat-message user editing">
				<Textarea
					aria-label="Edit message"
					disabled={historyEditBusy}
					value={editContent}
					onChange={onEditContentChange}
					onKeyDown={(event) => {
						if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
							event.preventDefault()
							onSaveEdit()
						}
						if (event.key === "Escape") onCancelEdit()
					}}
					autosize
					minRows={3}
				/>
				<ExternalContextParts parts={content.parts} />
				{images.length > 0 ? <MessageImages images={images} /> : null}
				<div className="chat-message-edit-actions">
					<Button size="xs" disabled={historyEditBusy} leftIcon={<Check size={14} />} onClick={onSaveEdit}>
						Resend
					</Button>
					<Button
						size="xs"
						disabled={historyEditBusy}
						variant="light"
						leftIcon={<Undo2 size={14} />}
						onClick={onRevert}
					>
						Revert
					</Button>
					<Button size="xs" disabled={historyEditBusy} variant="subtle" onClick={onCancelEdit}>
						Cancel
					</Button>
				</div>
			</div>
		)
	}

	return (
		<div className={`chat-message ${message.role}${editable ? " editable" : ""}`}>
			{!activityOnly && (streaming || editable || queued || sending) ? (
				<div className="chat-message-meta">
					{streaming ? <Spinner size="xs" /> : null}
					{sending || queued ? (
						<span className="chat-message-queued">{sending ? "sending" : "queued"}</span>
					) : null}
					{editable ? (
						<IconButton
							aria-label={message.role === "assistant" ? "Edit response and thinking" : "Edit and resend"}
							size="sm"
							variant="subtle"
							onClick={onStartEdit}
						>
							<Pencil size={14} />
						</IconButton>
					) : null}
				</div>
			) : null}
			<div
				onClick={userEditable ? onStartEdit : undefined}
				onKeyDown={
					userEditable
						? (event) => {
								if (event.key === "Enter") onStartEdit()
							}
						: undefined
				}
				role={userEditable ? "button" : undefined}
				tabIndex={userEditable ? 0 : undefined}
				className="chat-message-content markdown-content"
			>
				<MessageProse
					parts={displayParts ?? visibleParts}
					streaming={streaming}
					renderPart={(part) => <MessagePartView part={part} parts={content.parts} streaming={streaming} />}
					renderActivity={renderActivity}
				/>
			</div>
			{message.role !== "assistant" && !text && images.length === 0 && !hasExternalContext && !streaming ? (
				<Text size="sm">{sending || queued ? "Attachments pending" : "(empty)"}</Text>
			) : null}
			{!activityOnly && message.role === "assistant" && message.id && !streaming ? (
				<ReactionRow reaction={reaction} onReact={onReact} />
			) : null}
		</div>
	)
}
