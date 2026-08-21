import type { LocalChatMessage, ReactionType } from "@clara/shared"
import type { RefObject } from "react"
import { Text } from "@/ui"
import { hasMessageBody, isMessageStreaming } from "../message-utils"
import { MessageRow } from "./MessageRow"

export interface MessageListProps {
	messages: LocalChatMessage[]
	reactions: Record<number, ReactionType>
	isRunning: boolean
	isLoading: boolean
	streamError: string
	/** Client keys of optimistic steer rows awaiting their server id. */
	queuedSteerKeys: Set<string>
	/** Server ids of persisted steer rows awaiting delivery at a step boundary. */
	queuedSteerIds: Set<number>
	editingIndex: number | null
	editContent: string
	viewportRef: RefObject<HTMLDivElement | null>
	onEditContentChange: (value: string) => void
	onStartEdit: (index: number) => void
	onSaveEdit: () => void
	onRevert: (index: number) => void
	onCancelEdit: () => void
	onReact: (messageId: number, type: ReactionType) => void
}

function EmptyChat() {
	return (
		<div className="empty-state">
			<Text weight={800}>Ask Clara anything</Text>
			<Text tone="dimmed" size="sm">
				Type below to start. Your conversation streams in here.
			</Text>
		</div>
	)
}

/** Scrollable transcript of the active session. */
export function MessageList({
	messages,
	reactions,
	isRunning,
	isLoading,
	streamError,
	queuedSteerKeys,
	queuedSteerIds,
	editingIndex,
	editContent,
	viewportRef,
	onEditContentChange,
	onStartEdit,
	onSaveEdit,
	onRevert,
	onCancelEdit,
	onReact,
}: MessageListProps) {
	const rendered = messages
		.map((message, index) => ({ message, index }))
		.filter(
			({ message, index }) =>
				isMessageStreaming(message, index, messages.length, isRunning) || hasMessageBody(message),
		)

	return (
		<div className="chat-message-scroll" ref={viewportRef}>
			<div className="chat-message-stack">
				{rendered.map(({ message, index }) => (
					<MessageRow
						key={message.id ? `server-${message.id}` : (message.clientKey ?? `local-${index}`)}
						message={message}
						streaming={isMessageStreaming(message, index, messages.length, isRunning)}
						queued={
							(message.clientKey !== undefined && queuedSteerKeys.has(message.clientKey)) ||
							(message.id !== undefined && queuedSteerIds.has(message.id))
						}
						editing={editingIndex === index}
						editable={message.role === "user" && !isRunning && editingIndex === null}
						editContent={editContent}
						reaction={message.id ? reactions[message.id] : undefined}
						onEditContentChange={onEditContentChange}
						onStartEdit={() => onStartEdit(index)}
						onSaveEdit={onSaveEdit}
						onRevert={() => onRevert(index)}
						onCancelEdit={onCancelEdit}
						onReact={(type) => {
							if (message.id) onReact(message.id, type)
						}}
					/>
				))}
				{rendered.length === 0 && !isLoading ? <EmptyChat /> : null}
				{streamError ? (
					<Text tone="danger" size="sm">
						{streamError}
					</Text>
				) : null}
			</div>
		</div>
	)
}
