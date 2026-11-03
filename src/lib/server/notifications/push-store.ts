import { join } from "node:path"
import { userDataDir } from "../core/users"
import { conversationStateQuery } from "../chat/state-engine"
import { error } from "../http-kit"

export interface PushSubscription {
	id: string
	fid: string
	platform: "web" | "android"
	binding: string
	deviceId?: number
	expiresAt?: number
	afterId: number
	failures: number
	retryAt: number
	lastError?: string
}
export function notificationQuery<T>(fields: Record<string, unknown>): T {
	const result = conversationStateQuery<T & { problem?: string; status?: number }>("notification", fields)
	if (result?.problem) error(result.status ?? 400, result.problem)
	return result
}
/** Only delivery cursors live here; conversation storage owns the messages. */
export class PushStore {
	readonly path: string
	constructor(readonly directory: string) {
		this.path = join(directory, "push.json")
	}
	query<T>(command: string, fields: Record<string, unknown> = {}): T {
		return notificationQuery({ directory: this.directory, command, ...fields })
	}
	read(): PushSubscription[] {
		return this.query("subscriptions")
	}
}
export const pushStore = (userId: string) => new PushStore(userDataDir(userId))
