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
/** Presence follows the shared SOUL owner. */
export function presenceStore(): PresenceStore {
	return new PresenceStore(presenceQuery<string>("directory"))
}
export class PresenceStore {
	constructor(readonly directory: string) {}
	read(id: string): PresenceEntry {
		return presenceQuery("read", { directory: this.directory, id })
	}
	write(text: string, invocationId: string = randomUUID(), now = Date.now()): PresenceEntry {
		return presenceQuery("write", { directory: this.directory, text, invocationId, at: now })
	}
	writeAsync(text: string, invocationId: string = randomUUID(), now = Date.now()): Promise<PresenceEntry> {
		return presenceQueryAsync("write", { directory: this.directory, text, invocationId, at: now })
	}
	recentUnique(limit: number): { entries: PresenceEntry[]; warnings: string[] } {
		return presenceQuery("unique", { directory: this.directory, limit })
	}
	list(limit = 10, before?: string): PresencePage {
		return presenceQuery("list", { directory: this.directory, limit, before })
	}
}
