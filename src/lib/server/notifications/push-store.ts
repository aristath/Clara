import { join } from "node:path"
import { readJson } from "../files/records"
import { writeAtomicFile } from "../files/atomic"
import { userDataDir } from "../core/users"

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

/** Only delivery cursors live here; the Notifications conversation owns the messages. */
export class PushStore {
	readonly path: string
	constructor(directory: string) {
		this.path = join(directory, "push.json")
	}
	read(): PushSubscription[] {
		let value: unknown
		try {
			value = readJson(this.path)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
			throw error
		}
		if (
			!Array.isArray(value) ||
			value.some(
				(row: PushSubscription) =>
					!row ||
					typeof row.id !== "string" ||
					typeof row.fid !== "string" ||
					typeof row.binding !== "string" ||
					!["web", "android"].includes(row.platform) ||
					![row.afterId, row.failures, row.retryAt].every((n) => Number.isSafeInteger(n) && n >= 0) ||
					(row.deviceId !== undefined && !Number.isSafeInteger(row.deviceId)) ||
					(row.expiresAt !== undefined && !Number.isSafeInteger(row.expiresAt)),
			)
		)
			throw new Error("Push subscriptions need repair; the saved file has been preserved")
		return value as PushSubscription[]
	}
	update(change: (subscriptions: PushSubscription[]) => PushSubscription[]): void {
		writeAtomicFile(this.path, JSON.stringify(change(this.read())) + "\n")
	}
}

export const pushStore = (userId: string) => new PushStore(userDataDir(userId))
