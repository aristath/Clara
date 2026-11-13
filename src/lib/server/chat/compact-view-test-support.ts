import defaults from "../../../../packages/settings/defaults.json" with { type: "json" }
import { domainQuery } from "../core/domain-client"
import { contextCall } from "./context-engine"
import { documentSnapshot } from "./document"
import { contextSource, COMPACTED_CONTEXT, CONTEXT_SEGMENTS, type CompactSegment } from "./compact-view"
import type { IncomingChatMessage } from "./messages"

/** Component fixtures supply stored records to the actual native compact-view calculation.
 * Whole assembly integration is exercised separately through the Core owner. */
export function compactViewFixture(
	messages: IncomingChatMessage[],
	directory: string,
	sessionId: string,
	recent = defaults.chatCompaction.recentMessages,
	recipe?: string,
): IncomingChatMessage[] {
	const sources = messages.map(contextSource)
	const segments = contextCall<CompactSegment[][]>("compact-segments-batch", [sources])
	const counts = domainQuery<number[]>({ domain: "chat-context", op: "word-counts", segments })
	if (counts.error !== undefined) throw new Error(counts.error)
	const byId = new Map(
		documentSnapshot(directory, sessionId)?.messages.map((message) => [message.id, message.compact]),
	)
	const views = contextCall<
		{ unchanged?: boolean; segments?: CompactSegment[]; compacted?: boolean; content: unknown }[]
	>("compact-views", [sources, messages.map((message) => byId.get(message.id!)), counts.result, recent, recipe])
	return views.map((view, index) =>
		view.unchanged
			? messages[index]
			: {
					...messages[index],
					content: view.content,
					[COMPACTED_CONTEXT]: view.compacted ? true : undefined,
					[CONTEXT_SEGMENTS]: view.segments,
				},
	)
}
