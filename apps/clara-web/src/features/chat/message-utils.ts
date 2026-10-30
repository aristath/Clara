import { normalizeContent, textContent, type LocalChatMessage, type Message } from "@clara/shared"

export function messageFromRow(message: Message): LocalChatMessage {
	return {
		id: message.id,
		...(message.read_token ? { read_token: message.read_token } : {}),
		...(message.request_id ? { clientKey: message.request_id } : {}),
		role: message.role,
		content: normalizeContent(message.content),
	}
}

export function isMessageStreaming(message: LocalChatMessage, activeAssistantId: number | null): boolean {
	return activeAssistantId !== null && message.id === activeAssistantId && message.role === "assistant"
}

/** Replaying a run must not replace an already-visible body with its earlier prefix. */
export function mergeStreamContent(previous: LocalChatMessage["content"], incoming: LocalChatMessage["content"]) {
	const prefix = incoming.parts.every((part, index) => {
		const existing = previous.parts[index]
		return part.type === "text" && existing?.type === "text"
			? existing.text.startsWith(part.text)
			: JSON.stringify(part) === JSON.stringify(existing)
	})
	return prefix ? previous : incoming
}

/** Merge a fetched snapshot, preserving rows that advanced after the request began. */
export function mergeTranscript(
	current: LocalChatMessage[],
	incoming: LocalChatMessage[],
	baseline: LocalChatMessage[],
	liveIds: ReadonlySet<number> = new Set(),
): LocalChatMessage[] {
	const index = (rows: LocalChatMessage[]) => {
		const ids = new Map(rows.flatMap((row) => (row.id === undefined ? [] : [[row.id, row] as const])))
		const keys = new Map(
			rows.flatMap((row) => (row.clientKey === undefined ? [] : [[row.clientKey, row] as const])),
		)
		return (row: LocalChatMessage) =>
			(row.id === undefined ? undefined : ids.get(row.id)) ??
			(row.clientKey === undefined ? undefined : keys.get(row.clientKey))
	}
	const findLocal = index(current)
	const findStarted = index(baseline)
	const matched = new Set<LocalChatMessage>()
	const next = incoming.map((saved) => {
		const local = findLocal(saved)
		if (!local) return saved
		matched.add(local)
		const started = findStarted(local)
		const protectedContent = local.content !== started?.content || (local.id !== undefined && liveIds.has(local.id))
		return {
			...saved,
			...(local.clientKey ? { clientKey: local.clientKey } : {}),
			...(local.streamRevision ? { streamRevision: local.streamRevision } : {}),
			content:
				(local.streamRevision ?? 0) > (started?.streamRevision ?? 0)
					? local.content
					: protectedContent
						? mergeStreamContent(saved.content, local.content)
						: saved.content,
		}
	})
	for (const local of current) {
		if (matched.has(local)) continue
		const started = findStarted(local)
		if (local.id === undefined || local !== started || liveIds.has(local.id)) next.push(local)
	}
	return next.sort((a, b) => (a.id ?? Infinity) - (b.id ?? Infinity))
}

function textContentFromPart(part: ReturnType<typeof normalizeContent>["parts"][number]): string {
	return part.type === "text" ? part.text : ""
}

export function hasMessageBody(message: LocalChatMessage): boolean {
	const content = normalizeContent(message.content)
	// Tool parts render nothing on their own, but the server keeps rows that carry
	// them (splitAssistantMessage's delete predicate matches this one), so count
	// them as a body to keep client and server transcripts consistent after refresh.
	return content.parts.some(
		(part) =>
			part.type === "image" ||
			part.type === "audio" ||
			part.type === "video" ||
			part.type === "external_context" ||
			part.type === "tool_call" ||
			part.type === "tool_result" ||
			textContentFromPart(part).trim().length > 0,
	)
}

export interface SteerSplitInput {
	/** Server id of the pre-split assistant row, if it has one. */
	previousAssistantId: number | null
	/** Client key of the pre-split assistant row. */
	previousClientKey: string
	/** Server id of the fresh assistant row the continuation streams into. */
	newAssistantId: number
	/** Server ids of the delivered steer user rows. */
	deliveredIds: number[]
}

/**
 * Apply an assistant-message split to the local transcript. The pre-split row is
 * dropped when it has no body (mirroring the server's delete of an empty row), and
 * the fresh row is inserted after the LAST delivered steer row — that is where the
 * server's row lands (created_at order), not at the old row's index.
 */
export function steerSplitRows(messages: LocalChatMessage[], split: SteerSplitInput): LocalChatMessage[] {
	const previousIndex = messages.findIndex(
		(message) =>
			(split.previousAssistantId !== null && message.id === split.previousAssistantId) ||
			message.clientKey === split.previousClientKey,
	)
	let next = messages
	if (previousIndex >= 0 && !hasMessageBody(messages[previousIndex])) {
		next = next.filter((_, index) => index !== previousIndex)
	}
	if (next.some((message) => message.id === split.newAssistantId)) return next
	const row: LocalChatMessage = {
		role: "assistant",
		id: split.newAssistantId,
		clientKey: `steer-${split.newAssistantId}`,
		content: textContent(""),
	}
	let insertAfter = next.length - 1
	for (let i = next.length - 1; i >= 0; i--) {
		const id = next[i].id
		if (id !== undefined && split.deliveredIds.includes(id)) {
			insertAfter = i
			break
		}
	}
	return [...next.slice(0, insertAfter + 1), row, ...next.slice(insertAfter + 1)]
}

export function roleLabel(role: LocalChatMessage["role"]): string {
	return role === "assistant" ? "Clara" : "You"
}

export { textContent }
