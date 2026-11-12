import { createHash } from "node:crypto"
import { join } from "node:path"
import { mkdirSync, writeFileSync } from "node:fs"
import type { PresenceStore } from "./store"

/** Seed historical records made before text deduplication, preserving their original IDs and text. */
export function legacyPresence(store: PresenceStore, text: string, invocationId: string, now: number) {
	const id = createHash("sha256").update(invocationId).digest("hex")
	const entry = { id, created_at: new Date(now).toISOString(), text }
	mkdirSync(store.directory, { recursive: true })
	writeFileSync(
		join(store.directory, `${id}.md`),
		`---\n${JSON.stringify({ id, created_at: entry.created_at })}\n---\n${text}`,
		{ flag: "wx" },
	)
	return entry
}
