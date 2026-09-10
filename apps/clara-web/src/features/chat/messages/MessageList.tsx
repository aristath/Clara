import { displayText, type ActiveContextSummary, type LocalChatMessage, type ReactionType } from "@clara/shared"
import { Fragment, type Ref } from "react"
import { Text } from "@/ui"
import { hasMessageBody, isMessageStreaming } from "../message-utils"
import { MessageRow } from "./MessageRow"

export interface MessageListProps {
	messages: LocalChatMessage[]
	contextSummaries: ActiveContextSummary[]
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
	viewportRef: Ref<HTMLDivElement>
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
	contextSummaries,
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
	const summariesByIndex = new Map<number, ActiveContextSummary[]>()
	for (const summary of contextSummaries) {
		const index = rendered.findLastIndex(
			({ message }) => (message.id ?? Infinity) <= summary.coveredThroughMessageId,
		)
		if (index >= 0) summariesByIndex.set(index, [...(summariesByIndex.get(index) ?? []), summary])
	}

	return (
		<div className="chat-message-scroll" ref={viewportRef}>
			<div className="chat-message-stack">
				{rendered.map(({ message, index }, renderedIndex) => (
					<Fragment key={message.id ? `server-${message.id}` : (message.clientKey ?? `local-${index}`)}>
						<MessageRow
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
						{(summariesByIndex.get(renderedIndex) ?? []).map((summary) => (
							<details className="context-summary-divider" key={summary.summaryMessageId}>
								<summary>{summary.sourceMessageCount} earlier messages compacted</summary>
								<Text size="sm" tone="dimmed">
									{displayText(summary.content)}
								</Text>
							</details>
						))}
					</Fragment>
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
