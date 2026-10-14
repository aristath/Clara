import type { ActivityEnvelope } from "./types.ts"

/** Live delivery is an adapter over existing activity and committed run events. */
export const LIVE_RECEIPT_HEADER = "X-Clara-Run-Receipt"
export const LIVE_PROTOCOL = "clara-live-v1"
export const LIVE_HEARTBEAT_MS = 10_000
export const LIVE_TIMEOUT_MS = 35_000
export const LIVE_WINDOW_BYTES = 256 * 1024
export const LIVE_CHUNK_CHARS = 16 * 1024
export type LiveChannel = "activity" | "chat" | "playbook" | "input" | "output"
export interface LiveChatMetadata {
	runId: string
	assistantMessageId: number | null
	originalAssistantMessageId: number | null
}
export type LiveRequest =
	| {
			type: "subscribe"
			id: string
			channel: LiveChannel
			instance?: string
			after?: number
			sessionId?: string
			playbookId?: string
			runId?: string | null
			allowRecent?: boolean
	  }
	| { type: "unsubscribe"; id: string }
	| { type: "ack"; seq: number }
	| { type: "ping" }
export type LiveFrame =
	| { type: "hello"; instance: string }
	| { type: "heartbeat" }
	| { type: "subscribed"; id: string; metadata: LiveChatMetadata | null }
	| { type: "reset"; id: string; instance: string; cursor: number; reason: "restart" | "expired" | "invalid" }
	| { type: "error"; id: string; status: number; error: string }
	| { type: "activity"; id: string; seq: number; event: ActivityEnvelope }
	| { type: "data"; id: string; seq: number; data: string }
	| { type: "end"; id: string; seq: number }
	| { type: "level"; id: string; seq: number; peak: number; available: boolean }
