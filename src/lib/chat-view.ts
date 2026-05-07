import { marked } from "marked"
import { parseSegments, type Segment } from "$lib/think-segments"
import type { ChatMessage } from "$lib/types/chat"

marked.setOptions({ breaks: true })

export type ReactionType = "heart" | "thumbs_up" | "thumbs_down"
export type LocalChatMessage = ChatMessage & { clientKey?: string }

export const REACTION_TYPES: ReadonlyArray<readonly [ReactionType, string]> = [
	["heart", "❤️"],
	["thumbs_up", "👍"],
	["thumbs_down", "👎"],
]

const SEGMENT_CACHE_LIMIT = 200
const segmentCache = new Map<string, Segment[]>()

export function renderMarkdown(text: string): string {
	return marked.parse(text) as string
}

export function getCachedSegments(content: string, isStreaming: boolean): Segment[] {
	if (isStreaming) return parseSegments(content)
	let segments = segmentCache.get(content)
	if (!segments) {
		segments = parseSegments(content)
		if (segmentCache.size >= SEGMENT_CACHE_LIMIT) {
			const firstKey = segmentCache.keys().next().value
			if (firstKey !== undefined) segmentCache.delete(firstKey)
		}
		segmentCache.set(content, segments)
	}
	return segments
}

export function clearChatSegmentCache(): void {
	segmentCache.clear()
}
