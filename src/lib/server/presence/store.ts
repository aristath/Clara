import { createHash, randomUUID } from "node:crypto"
import { constants, closeSync, existsSync, openSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { identityOwner } from "../core/identity"
import { userDataDir } from "../core/users"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic"

export interface PresenceEntry {
	id: string
	created_at: string
	text: string
}

/** Formatting differences do not create a new state; wording, case and punctuation still matter. */
function presenceTextKey(text: string): string {
	return text.normalize("NFC").trim().replace(/\s+/gu, " ")
}

/** Presence follows SOUL ownership, including generic autonomy's main-profile identity. */
export function presenceStore(): PresenceStore {
	return new PresenceStore(join(userDataDir(identityOwner("soul")), "presence"))
}

export class PresenceStore {
	constructor(readonly directory: string) {}

	read(id: string): PresenceEntry {
		if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Invalid presence entry id; use presence_read to list entries.")
		assertRealDirectory(this.directory)
		const fd = openSync(join(this.directory, `${id}.md`), constants.O_RDONLY | constants.O_NOFOLLOW)
		let raw: string
		try {
			raw = readFileSync(fd, "utf8")
		} finally {
			closeSync(fd)
		}
		const end = raw.indexOf("\n---\n", 4)
		if (!raw.startsWith("---\n") || end < 0) throw new Error("Unreadable presence metadata")
		const meta = JSON.parse(raw.slice(4, end)) as Record<string, unknown> | null
		if (meta?.id !== id || typeof meta.created_at !== "string" || !Number.isFinite(Date.parse(meta.created_at)))
			throw new Error("Invalid presence metadata")
		return { id, created_at: meta.created_at, text: raw.slice(end + 5) }
	}

	write(text: string, invocationId: string = randomUUID(), now = Date.now()): PresenceEntry {
		if (typeof text !== "string" || !text.trim()) throw new Error("Presence text must not be empty.")
		const key = presenceTextKey(text)
		const existing = this.list(Number.MAX_SAFE_INTEGER).entries.find((entry) => presenceTextKey(entry.text) === key)
		if (existing) return existing
		const id = createHash("sha256").update(invocationId).digest("hex")
		const entry = { id, created_at: new Date(now).toISOString(), text }
		try {
			writeAtomicFile(
				join(this.directory, `${id}.md`),
				`---\n${JSON.stringify({ id, created_at: entry.created_at })}\n---\n${text}`,
				true,
			)
			return entry
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
			const previous = this.read(id)
			if (presenceTextKey(previous.text) !== key)
				throw new Error(
					"This invocation already saved different presence text; inspect the original receipt.",
					{ cause: error },
				)
			return previous
		}
	}

	/** Choose distinct states before applying the context window; historical files remain readable. */
	recentUnique(limit: number): { entries: PresenceEntry[]; warnings: string[] } {
		const { entries, warnings } = this.list(Number.MAX_SAFE_INTEGER)
		const seen = new Set<string>()
		return {
			entries: entries
				.filter((entry) => {
					const key = presenceTextKey(entry.text)
					if (seen.has(key)) return false
					seen.add(key)
					return true
				})
				.slice(0, limit),
			warnings,
		}
	}

	list(limit = 10, before?: string): { entries: PresenceEntry[]; next_before: string | null; warnings: string[] } {
		assertRealDirectory(this.directory)
		if (!existsSync(this.directory)) return { entries: [], next_before: null, warnings: [] }
		const warnings: string[] = []
		const entries = readdirSync(this.directory)
			.filter((name) => /^[a-f0-9]{64}\.md$/.test(name))
			.flatMap((name) => {
				try {
					return [this.read(name.slice(0, -3))]
				} catch {
					warnings.push(`Presence entry ${name.slice(0, -3)} is unreadable; it was preserved.`)
					return []
				}
			})
			.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
		const start = before ? entries.findIndex((entry) => entry.id === before) + 1 : 0
		if (before && start === 0) throw new Error("Presence cursor is unavailable; list again without before.")
		const page = entries.slice(start, start + limit)
		return { entries: page, next_before: start + page.length < entries.length ? page.at(-1)!.id : null, warnings }
	}
}
