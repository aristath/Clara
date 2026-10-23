import { sfxSource } from "./SfxPart"
import { ShortcodePart } from "./ShortcodePart"
import { shortcodeReceipt, shortcodeLabel } from "@clara/shared"
import { MessageVideo } from "./MessageVideo"
import {
	displayText,
	normalizeContent,
	normalizeDisplayContent,
	type ImagePart,
	type MessagePart,
	type LocalChatMessage,
	type ReactionType,
	type ToolResultPart,
	type AssistantTextEdit,
} from "@clara/shared"
import { Check, Pencil, Undo2 } from "lucide-react"
import { useMemo } from "react"
import { Button, IconButton, Spinner, Text, Textarea } from "@/ui"
import { ExternalContextParts } from "./ExternalContextParts"
import { MarkdownSegments } from "./MarkdownSegments"
import { MessageAudio } from "./MessageAudio"
import { MessageImages } from "./MessageImages"
import { ReactionRow } from "./ReactionRow"
import { StructuredToolParts, toolCallStatus } from "./StructuredToolParts"
import { AssistantMessageEditor } from "./AssistantMessageEditor"

export interface MessageRowProps {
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
	const toolResults = useMemo(
		() =>
			new Map(
				content.parts
					.filter((part): part is ToolResultPart => part.type === "tool_result")
					.map((part) => [part.id, part]),
			),
		[content],
	)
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
	function isSound(index: number) {
		const part = visibleParts[index]
		return part?.type === "tool_call" && sfxSource(part) !== null
	}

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
			{streaming || editable || queued || sending ? (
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
				className="chat-message-content"
			>
				{visibleParts.map((part, index) => {
					if (part.type === "text") {
						return part.text ? (
							<MarkdownSegments
								key={`text:${index}`}
								text={part.text}
								streaming={streaming}
								joinBefore={isSound(index - 1) && !/^\s*\n/.test(part.text)}
								joinAfter={isSound(index + 1) && !/\n\s*$/.test(part.text)}
							/>
						) : null
					}
					if (part.type === "tool_call" && part.shortcode)
						return <ShortcodePart key={`shortcode:${part.id}`} call={part} parts={content.parts} />
					if (part.type === "tool_result") {
						const receipt = shortcodeReceipt(part, content.parts)
						if (receipt)
							return content.parts.some(
								(p) => p.type === "tool_call" && p.id === receipt.callId,
							) ? null : (
								<StructuredToolParts
									key={`receipt:${part.id}`}
									parts={[part]}
									label={shortcodeLabel(receipt, part.result)}
								/>
							)
					}
					if (part.type === "tool_call" || part.type === "tool_result") {
						return (
							<StructuredToolParts
								key={`tool:${part.id}:${index}`}
								parts={[part]}
								status={
									part.type === "tool_call" ? toolCallStatus(part, toolResults, streaming) : undefined
								}
							/>
						)
					}
					if (part.type === "external_context") {
						return <ExternalContextParts key={`context:${part.source}:${index}`} parts={[part]} />
					}
					if (part.type === "audio")
						return <MessageAudio key={`audio:${part.assetId}:${index}`} part={part} />
					if (part.type === "video")
						return <MessageVideo key={`video:${part.assetId}:${index}`} part={part} />
					return <MessageImages key={`image:${part.assetId}:${index}`} images={[part]} />
				})}
			</div>
			{message.role !== "assistant" && !text && images.length === 0 && !hasExternalContext && !streaming ? (
				<Text size="sm">{sending || queued ? "Attachments pending" : "(empty)"}</Text>
			) : null}
			{message.role === "assistant" && message.id && !streaming ? (
				<ReactionRow reaction={reaction} onReact={onReact} />
			) : null}
		</div>
	)
}
