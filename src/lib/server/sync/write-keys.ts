/**
 * Pipe write idempotency (SPEC §7).
 *
 * The box stores accepted `idemKey`s for 24 h and replays the original
 * `write.ack` on duplicates. The table lives in the user DB (per-user, like
 * the data the writes target). Created in user-db.ts DDL; pruned on access.
 */

import { getSessionsHandle } from "$lib/server/core/user-db"

const WRITE_KEY_TTL_MS = 24 * 60 * 60 * 1000

export interface WriteKeyOutcome {
	/** True when this idemKey was already accepted — `ack` is the original response. */
	seen: boolean
	ack?: unknown
}

/**
 * Look up an idemKey. When unseen, records it (with the pending ack recorded
 * later via `recordWriteAck`) and returns {seen: false}.
 */
export function checkWriteKey(idemKey: string): WriteKeyOutcome {
	const handle = getSessionsHandle()
	pruneWriteKeys(handle)
	const row = handle.db.prepare(`SELECT ack_json FROM write_keys WHERE idem_key = ?`).get(idemKey) as
		| { ack_json: string }
		| undefined
	if (!row) {
		handle.db
			.prepare(`INSERT INTO write_keys (idem_key, created_at, ack_json) VALUES (?, ?, ?)`)
			.run(idemKey, Date.now(), "null")
		return { seen: false }
	}
	try {
		return { seen: true, ack: JSON.parse(row.ack_json) }
	} catch {
		return { seen: true, ack: null }
	}
}

/** Store the ack for a previously-seen key (or the ack once the write completes). */
export function recordWriteAck(idemKey: string, ack: unknown): void {
	const handle = getSessionsHandle()
	handle.db.prepare(`UPDATE write_keys SET ack_json = ? WHERE idem_key = ?`).run(JSON.stringify(ack), idemKey)
}

function pruneWriteKeys(handle: ReturnType<typeof getSessionsHandle>): void {
	const cutoff = Date.now() - WRITE_KEY_TTL_MS
	handle.db.prepare(`DELETE FROM write_keys WHERE created_at < ?`).run(cutoff)
}
