import { useReadReceipts } from "../use-read-receipts"
import { normalizeContent, type AssistantTextEdit, type LocalChatMessage, type ReactionType } from "@clara/shared"
import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react"
import { Button, Text } from "@/ui"
import { hasMessageBody, isMessageStreaming } from "../message-utils"
import { MessageRow } from "./MessageRow"
import { ActivityGroup } from "./ActivityGroup"
import { groupMessageActivities } from "./activity-groups"
import { ReactionRow } from "./ReactionRow"
import { MessageActions } from "./MessageActions"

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
	onResend?: (index: number) => void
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
	onResend,
	onRevert,
	onCancelEdit,
	onReact,
}: MessageListProps) {
	const [selection, setSelection] = useState<{ sessionKey: string | null; id: number } | null>(null)
	const selectedId = selection?.sessionKey === sessionKey ? selection?.id : null
	if (
		selection &&
		(selection.sessionKey !== sessionKey || isRunning || !messages.some((message) => message.id === selection.id))
	)
		setSelection(null)
	const [historyWindow, setHistoryWindow] = useState({ sessionKey, count: PAGE_SIZE })
	// Reset only pagination on a session switch; keep the viewport's lifecycle intact.
	if (historyWindow.sessionKey !== sessionKey) setHistoryWindow({ sessionKey, count: PAGE_SIZE })
	const visibleCount = historyWindow.sessionKey === sessionKey ? historyWindow.count : PAGE_SIZE
	const scrollRef = useRef<HTMLDivElement | null>(null)
	useReadReceipts(sessionKey, messages, scrollRef, editingIndex !== null || historyEditBusy, visibleCount)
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

	const projected = useMemo(
		() =>
			groupMessageActivities(rendered, {
				isRunning,
				activeIndex:
					rendered.find(({ message }) => isMessageStreaming(message, activeAssistantId))?.index ?? null,
				editingIndex,
			}),
		[rendered, isRunning, activeAssistantId, editingIndex],
	)
	function canEdit(message: LocalChatMessage) {
		return (
			(message.role === "user" || normalizeContent(message.content).parts.some((part) => part.type === "text")) &&
			message.id !== undefined &&
			!isRunning &&
			!historyEditBusy &&
			editingIndex === null
		)
	}
	function canSelect(message: LocalChatMessage) {
		return message.id !== undefined && !isRunning && !historyEditBusy && editingIndex === null
	}
	function select(index: number) {
		const message = messages[index]
		if (message && canSelect(message)) setSelection({ sessionKey, id: message.id! })
	}
	function actions(index: number) {
		const message = messages[index]
		if (message?.id !== selectedId || editingIndex !== null) return null
		return (
			<MessageActions
				assistant={message.role === "assistant"}
				editable={canEdit(message)}
				busy={historyEditBusy || isRunning}
				resendable={
					Boolean(onResend) &&
					(message.role === "user" || messages.slice(0, index).some((row) => row.role === "user"))
				}
				onEdit={() => {
					setSelection(null)
					onStartEdit(index)
				}}
				onResend={() => onResend?.(index)}
				onRevert={() => onRevert(index)}
				onCancel={() => setSelection(null)}
			/>
		)
	}
	function sourceActions(owner: number) {
		const source = projected.find((row) => row.index === owner)
		if (!source?.activityOnly) return null
		const { message, index } = source
		return (
			<div className="activity-message-actions">
				{actions(index)}
				{message.id !== undefined && !isMessageStreaming(message, activeAssistantId) ? (
					<ReactionRow reaction={reactions[message.id]} onReact={(type) => onReact(message.id!, type)} />
				) : null}
			</div>
		)
	}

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
				{projected.map(({ message, index, parts, activityOnly }) => {
					if (message.role === "assistant" && !parts.length && editingIndex !== index) return null
					return (
						<MessageRow
							key={message.clientKey ?? (message.id ? `server-${message.id}` : `local-${index}`)}
							message={message}
							displayParts={message.role === "assistant" ? parts : undefined}
							activityOnly={activityOnly}
							renderActivity={(group) => (
								<ActivityGroup
									group={group}
									renderMessageActions={sourceActions}
									onSelectMessage={(owner) => select(owner)}
									canSelectMessage={(owner) => canSelect(messages[owner])}
								/>
							)}
							streaming={isMessageStreaming(message, activeAssistantId)}
							sending={message.clientKey !== undefined && sendingKeys.has(message.clientKey)}
							queued={
								(message.clientKey !== undefined && queuedSteerKeys.has(message.clientKey)) ||
								(message.id !== undefined && queuedSteerIds.has(message.id))
							}
							editing={editingIndex === index}
							historyEditBusy={historyEditBusy || isRunning}
							editable={canSelect(message)}
							onSelect={canSelect(message) ? () => select(index) : undefined}
							actions={activityOnly ? null : actions(index)}
							editContent={editContent}
							reaction={message.id ? reactions[message.id] : undefined}
							onEditContentChange={onEditContentChange}
							onSaveEdit={onSaveEdit}
							onSaveAssistantEdit={onSaveAssistantEdit}
							onRevert={() => onRevert(index)}
							onCancelEdit={onCancelEdit}
							onReact={(type) => {
								if (message.id) onReact(message.id, type)
							}}
						/>
					)
				})}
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
