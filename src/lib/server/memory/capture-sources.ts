import { chatStore } from "../chat/file-store"
import { isInternalSessionMetadata } from "../chat/internal-sessions"
import { readerSource } from "../chat/message-reader"
import { isContinuation } from "../chat/continuation"
import { searchableMessageText } from "../chat/search"
import type { ToolContext } from "../tools/types"
import type { SourceSelection } from "./accounts"

/** A private/runtime input can identify an operation without becoming human testimony. */
export function captureAnchor(ctx?: ToolContext): number {
	if (!ctx?.sessionId) return 0
	return (
		chatStore()
			.messages(ctx.sessionId)
			.findLast(
				(row) => row.role === "user" && !isContinuation(searchableMessageText(row.content, false, row.role)),
			)?.id ?? 0
	)
}

/** Read-time backfill and ordinary conversation use the same trusted original-message references. */
export function captureSources(ctx?: ToolContext): SourceSelection[] {
	if (!ctx?.sessionId) return []
	const files = chatStore()
	const session = files.session(ctx.sessionId)
	if (!session) return []
	const selected = readerSource(ctx.sessionId, files)
	if (selected && !isInternalSessionMetadata(files.session(selected.session_id)?.meta)) return [selected]
	if ((ctx.profile && ctx.profile !== "chat") || isInternalSessionMetadata(session.meta)) return []
	const rows = files.messages(ctx.sessionId)
	const index = rows.findLastIndex(
		(row) => row.role === "user" && !isContinuation(searchableMessageText(row.content, false, row.role)),
	)
	if (index < 0) return []
	const sources: SourceSelection[] = []
	for (let i = index; i >= 0 && rows[i].role === "user"; i--)
		sources.unshift({ session_id: ctx.sessionId, message_id: rows[i].id })
	return sources
}
