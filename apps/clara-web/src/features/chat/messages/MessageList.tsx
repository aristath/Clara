import { normalizeContent, type AssistantTextEdit, type LocalChatMessage, type ReactionType } from "@clara/shared"
import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react"
import { Button, Text } from "@/ui"
import { hasMessageBody, isMessageStreaming } from "../message-utils"
import { MessageRow } from "./MessageRow"

const PAGE_SIZE = 10
const EMPTY_SENDING_KEYS = new Set<string>()

export interface MessageListProps {
	sessionKey?: string | null
	messages: LocalChatMessage[]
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
	historyEditBusy?: boolean
	editContent: string
	viewportRef: Ref<HTMLDivElement>
	onEditContentChange: (value: string) => void
	onStartEdit: (index: number) => void
	onSaveEdit: () => void
	onSaveAssistantEdit?: (edits: AssistantTextEdit[]) => void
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
	sessionKey = null,
	messages,
	reactions,
	isRunning,
	activeAssistantId = null,
	isLoading,
	streamError,
	queuedSteerKeys,
	queuedSteerIds,
	sendingKeys = EMPTY_SENDING_KEYS,
	editingIndex,
	historyEditBusy = false,
	editContent,
	viewportRef,
	onEditContentChange,
	onStartEdit,
	onSaveEdit,
	onSaveAssistantEdit,
	onRevert,
	onCancelEdit,
	onReact,
}: MessageListProps) {
	const [historyWindow, setHistoryWindow] = useState({ sessionKey, count: PAGE_SIZE })
	// Reset only pagination on a session switch; keep the viewport's lifecycle intact.
	if (historyWindow.sessionKey !== sessionKey) setHistoryWindow({ sessionKey, count: PAGE_SIZE })
	const visibleCount = historyWindow.sessionKey === sessionKey ? historyWindow.count : PAGE_SIZE
	const scrollRef = useRef<HTMLDivElement | null>(null)
	const pendingScroll = useRef<{ sessionKey: string | null; height: number; top: number } | null>(null)
	useImperativeHandle(viewportRef, () => scrollRef.current!, [])
	const { rendered, hasEarlier } = useMemo(() => {
		const rows: { message: LocalChatMessage; index: number }[] = []
		// Only inspect enough rows for the visible page and the Load more button.
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index]
			if (
				!isMessageStreaming(message, activeAssistantId) &&
				!hasMessageBody(message) &&
				!(
					message.clientKey !== undefined &&
					(sendingKeys.has(message.clientKey) || queuedSteerKeys.has(message.clientKey))
				)
			)
				continue
			if (rows.length === visibleCount) return { rendered: rows.reverse(), hasEarlier: true }
			rows.push({ message, index })
		}
		return { rendered: rows.reverse(), hasEarlier: false }
	}, [messages, activeAssistantId, sendingKeys, queuedSteerKeys, visibleCount])

	function loadEarlier() {
		const viewport = scrollRef.current
		if (viewport) pendingScroll.current = { sessionKey, height: viewport.scrollHeight, top: viewport.scrollTop }
		setHistoryWindow((current) => ({
			sessionKey,
			count: (current.sessionKey === sessionKey ? current.count : PAGE_SIZE) + PAGE_SIZE,
		}))
	}

	useLayoutEffect(() => {
		const viewport = scrollRef.current
		const previous = pendingScroll.current
		if (viewport && previous?.sessionKey === sessionKey)
			viewport.scrollTop = previous.top + viewport.scrollHeight - previous.height
		pendingScroll.current = null
	}, [sessionKey, visibleCount])

	return (
		<div className="chat-message-scroll" ref={scrollRef}>
			<div className="chat-message-stack">
				{hasEarlier ? (
					<div className="chat-load-more">
						<Button size="sm" variant="subtle" onClick={loadEarlier}>
							Load more
						</Button>
					</div>
				) : null}
				{rendered.map(({ message, index }) => (
					<MessageRow
						key={message.clientKey ?? (message.id ? `server-${message.id}` : `local-${index}`)}
						message={message}
						streaming={isMessageStreaming(message, activeAssistantId)}
						sending={message.clientKey !== undefined && sendingKeys.has(message.clientKey)}
						queued={
							(message.clientKey !== undefined && queuedSteerKeys.has(message.clientKey)) ||
							(message.id !== undefined && queuedSteerIds.has(message.id))
						}
						editing={editingIndex === index}
						historyEditBusy={historyEditBusy || isRunning}
						editable={
							(message.role === "user" ||
								normalizeContent(message.content).parts.some((part) => part.type === "text")) &&
							message.id !== undefined &&
							!isRunning &&
							!historyEditBusy &&
							editingIndex === null
						}
						editContent={editContent}
						reaction={message.id ? reactions[message.id] : undefined}
						onEditContentChange={onEditContentChange}
						onStartEdit={() => onStartEdit(index)}
						onSaveEdit={onSaveEdit}
						onSaveAssistantEdit={onSaveAssistantEdit}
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
