import { conversationQuery } from "../../chat/conversation-engine.ts"
import type { JobRecord } from "./model.ts"

export class JobStorageError extends Error {}
export const jobId = (value: unknown): value is string =>
	typeof value === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(value)
export function parseJob(value: unknown): JobRecord {
	return conversationQuery({ op: "job-parse", value })
}
export interface Payload {
	revision: number
	value: unknown
}
