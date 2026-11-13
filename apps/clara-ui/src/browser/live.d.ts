import type { ActivityEnvelope } from "./types.js"
/** Live delivery is an adapter over existing activity and committed run events. */
export declare const LIVE_RECEIPT_HEADER = "X-Clara-Run-Receipt"
export declare const LIVE_PROTOCOL = "clara-live-v1"
export declare const LIVE_HEARTBEAT_MS = 10000
export declare const LIVE_TIMEOUT_MS = 35000
export declare const LIVE_WINDOW_BYTES: number
export declare const LIVE_CHUNK_CHARS: number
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
	| {
			type: "unsubscribe"
			id: string
	  }
	| {
			type: "ack"
			seq: number
	  }
	| {
			type: "ping"
	  }
export type LiveFrame =
	| {
			type: "hello"
			instance: string
	  }
	| {
			type: "heartbeat"
	  }
	| {
			type: "subscribed"
			id: string
			metadata: LiveChatMetadata | null
	  }
	| {
			type: "reset"
			id: string
			instance: string
			cursor: number
			reason: "restart" | "expired" | "invalid"
	  }
	| {
			type: "error"
			id: string
			status: number
			error: string
	  }
	| {
			type: "activity"
			id: string
			seq: number
			event: ActivityEnvelope
	  }
	| {
			type: "data"
			id: string
			seq: number
			data: string
	  }
	| {
			type: "end"
			id: string
			seq: number
	  }
	| {
			type: "level"
			id: string
			seq: number
			peak: number
			available: boolean
	  }
