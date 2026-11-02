import { resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { presenceQuery, presenceQueryAsync } from "./engine.ts"

export interface PresenceEntry {
	id: string
	created_at: string
	text: string
}
interface PresencePage {
	entries: PresenceEntry[]
	next_before: string | null
	warnings: string[]
}
function writeArgs(directory: string, text: string, invocationId: string, at: number) {
	if (typeof text !== "string" || !text.trim()) throw new Error("Presence text must not be empty.")
	return { directory: resolve(directory), text, invocationId, at }
}
/** Presence follows the identity worker's existing SOUL ownership. */
export function presenceStore(): PresenceStore {
	return new PresenceStore(presenceQuery<string>("directory"))
}
export class PresenceStore {
	constructor(readonly directory: string) {}
	read(id: string): PresenceEntry {
		return presenceQuery("read", { directory: this.directory, id })
	}
	write(text: string, invocationId: string = randomUUID(), now = Date.now()): PresenceEntry {
		const args = writeArgs(this.directory, text, invocationId, now)
		const guard = presenceQuery("prepare-write", { directory: args.directory })
		return presenceQuery("write", { ...args, guard })
	}
	async writeAsync(text: string, invocationId: string = randomUUID(), now = Date.now()): Promise<PresenceEntry> {
		const args = writeArgs(this.directory, text, invocationId, now)
		const guard = await presenceQueryAsync("prepare-write", { directory: args.directory })
		return presenceQueryAsync("write", { ...args, guard })
	}
	recentUnique(limit: number): { entries: PresenceEntry[]; warnings: string[] } {
		return presenceQuery("unique", { directory: this.directory, limit })
	}
	list(limit = 10, before?: string): PresencePage {
		return presenceQuery("list", { directory: this.directory, limit, before })
	}
}
