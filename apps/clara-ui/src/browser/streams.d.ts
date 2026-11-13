import { type MessageContent, type ActivityEnvelope, type ChatContextUsage, type ChatStreamEvent } from "./types.js"
import type {
	PlaybookLiveStreamEvent,
	PlaybookRunViewEffect,
	PlaybookRunViewState,
	PlaybookRunStatus,
} from "./types.js"
export declare const CHAT_STREAM_LIVENESS_HEADER = "X-Clara-Chat-Liveness"
export declare const CHAT_STREAM_HEARTBEAT_MS = 10000
export declare const CHAT_STREAM_IDLE_TIMEOUT_MS = 45000
export declare const CHAT_STREAM_END_LINE = '{"type":"stream_end"}'
/** A transport failure: callers resume the existing run from their committed event cursor. */
export declare class ChatStreamInterruptedError extends Error {
	constructor(message?: string)
}
export type ChatStreamResult =
	| {
			type: "message"
			content: MessageContent
	  }
	| {
			type: "error"
			content: MessageContent
			error: string
	  }
	| {
			type: "empty"
	  }
export declare function encodeChatStreamEvent(event: ChatStreamEvent, eventIndex?: number): string
export declare function parseChatStreamLine(line: string): ChatStreamEvent | null
export declare function parseChatContextUsage(value: unknown): ChatContextUsage | null
/** Append committed message parts without overwriting previously received attachments. */
export declare function appendChatMessagePart(
	content: MessageContent,
	part: Extract<
		ChatStreamEvent,
		{
			type: "text" | "tool_call" | "tool_result" | "image" | "audio" | "video"
		}
	>,
): MessageContent
export declare function readChatStream(
	body: ReadableStream<Uint8Array>,
	options?: {
		signal?: AbortSignal
		idleTimeoutMs?: number
		requireEndEvent?: boolean
		isActive?: () => boolean
		onContent?: (content: MessageContent) => void
		onContextUsage?: (usage: ChatContextUsage) => void
		onNotice?: (text: string) => void
		onRetry?: (attempt: number) => void
		onSteer?: (
			steer: Extract<
				ChatStreamEvent,
				{
					type: "steer"
				}
			>,
		) => void
		onEventIndex?: (eventIndex: number) => void
		initialContent?: MessageContent
		afterEventIndex?: number
	},
): Promise<ChatStreamResult>
export declare function parsePlaybookRunStreamLine(rawLine: string): PlaybookLiveStreamEvent | null
export declare function readPlaybookRunStream(
	body: ReadableStream<Uint8Array>,
	onEvent: (event: PlaybookLiveStreamEvent) => void,
): Promise<void>
export declare function readActivityStream(
	body: ReadableStream<Uint8Array>,
	onEvent: (event: ActivityEnvelope) => void,
	options?: {
		isActive?: () => boolean
	},
): Promise<void>
export declare function initialPlaybookRunViewState(status?: PlaybookRunStatus): PlaybookRunViewState
export declare function applyPlaybookRunEvent(
	state: PlaybookRunViewState,
	event: PlaybookLiveStreamEvent,
	nowText?: string,
): {
	state: PlaybookRunViewState
	effect?: PlaybookRunViewEffect
}
