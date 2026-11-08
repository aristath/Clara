import { resolveChatCompaction } from "@clara/shared"
import { compactSegments, contextSource, hasCompactableText, type CompactRecord } from "./compact-view"
import { contextCall } from "./context-engine"
import type { IncomingChatMessage } from "./messages"

/** Derived-view fixtures supply an outcome; actual model execution is tested in Go. */
export function compactRecordFixture(message: IncomingChatMessage, output: string): CompactRecord {
	const segments = compactSegments(message)
	const outcomes = hasCompactableText(segments)
		? segments.filter((s) => s.type === "text").map(() => ({ output, finish_reason: "stop" }))
		: []
	return contextCall("compact-finish", [
		contextSource(message),
		resolveChatCompaction(),
		Date.now(),
		outcomes,
		segments,
	])
}
