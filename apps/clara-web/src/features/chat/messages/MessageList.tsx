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
	activeAssistantId?: number | null
	isLoading: boolean
	streamError: string
	/** Client keys of optimistic steer rows awaiting their server id. */
	queuedSteerKeys: Set<string>
	/** Server ids of persisted steer rows awaiting delivery at a step boundary. */
	queuedSteerIds: Set<number>
	sendingKeys?: Set<string>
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
	activeAssistantId = null,
	isLoading,
	streamError,
	queuedSteerKeys,
	queuedSteerIds,
	sendingKeys = new Set(),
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
			({ message }) =>
				isMessageStreaming(message, activeAssistantId) ||
				hasMessageBody(message) ||
				(message.clientKey !== undefined &&
					(sendingKeys.has(message.clientKey) || queuedSteerKeys.has(message.clientKey))),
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
					<Fragment key={message.clientKey ?? (message.id ? `server-${message.id}` : `local-${index}`)}>
						<MessageRow
							message={message}
							streaming={isMessageStreaming(message, activeAssistantId)}
							sending={message.clientKey !== undefined && sendingKeys.has(message.clientKey)}
							queued={
								(message.clientKey !== undefined && queuedSteerKeys.has(message.clientKey)) ||
								(message.id !== undefined && queuedSteerIds.has(message.id))
							}
							editing={editingIndex === index}
							editable={
								message.role === "user" &&
								message.id !== undefined &&
								!isRunning &&
								editingIndex === null
							}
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
