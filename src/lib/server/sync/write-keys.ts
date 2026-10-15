/**
 * Pipe write idempotency (SPEC §7).
 *
 * The box stores accepted `idemKey`s for 24 h and replays the original
 * `write.ack` on duplicates. The table lives in the user DB (per-user, like
 * the data the writes target). Created in user-db.ts DDL; pruned on access.
 */

import { getUserStateHandle } from "$lib/server/core/user-db"

const WRITE_KEY_TTL_MS = 24 * 60 * 60 * 1000
type SessionsHandle = ReturnType<typeof getUserStateHandle>

export interface WriteKeyOutcome {
	/** True when this idemKey was already accepted — `ack` is the original response. */
	seen: boolean
	ack?: unknown
}

/** Read an existing receipt without reserving a new operation. */
export function lookupWriteKey(idemKey: string, handle: SessionsHandle = getUserStateHandle()): WriteKeyOutcome {
	const row = handle.db
		.prepare("SELECT ack_json FROM write_keys WHERE idem_key=? AND created_at>=?")
		.get(idemKey, Date.now() - WRITE_KEY_TTL_MS) as { ack_json: string } | undefined
	if (!row) return { seen: false }
	try {
		return { seen: true, ack: JSON.parse(row.ack_json) as unknown }
	} catch {
		return { seen: true, ack: null }
	}
}

/**
 * Look up an idemKey. When unseen, records it (with the pending ack recorded
 * later via `recordWriteAck`) and returns {seen: false}.
 */
export function checkWriteKey(idemKey: string, handle: SessionsHandle = getUserStateHandle()): WriteKeyOutcome {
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

/** A retryable notification storage failure must not become a permanent write receipt. */
export function releasePendingWriteKey(idemKey: string, handle: SessionsHandle = getUserStateHandle()): void {
	handle.db.prepare("DELETE FROM write_keys WHERE idem_key = ? AND ack_json = 'null'").run(idemKey)
}

/** Store the ack for a previously-seen key (or the ack once the write completes). */
export function recordWriteAck(idemKey: string, ack: unknown, handle: SessionsHandle = getUserStateHandle()): void {
	handle.db.prepare(`UPDATE write_keys SET ack_json = ? WHERE idem_key = ?`).run(JSON.stringify(ack), idemKey)
}

/**
 * Device-originated writes must not replay an acknowledgement recorded for
 * another phone. Other operations retain the legacy namespace so writes
 * accepted before device scoping still replay their original acknowledgement.
 */
export function pipeWriteKey(op: string, idemKey: string, devicePubkey?: string): string {
	if (!devicePubkey || !DEVICE_SCOPED_WRITE_OPS.has(op)) return idemKey
	return `device:${devicePubkey}:${idemKey}`
}

const DEVICE_SCOPED_WRITE_OPS = new Set([
	"notification.ack",
	"automation.rule.create",
	"automation.rule.update",
	"automation.rule.archive",
	"automation.rule.restore",
	"automation.run.approve",
	"automation.run.deny",
	"automation.run.cancel",
	"automation.event.batch",
	"phone.device.command.ack",
	"phone.device.command.result",
])

function pruneWriteKeys(handle: SessionsHandle): void {
	const cutoff = Date.now() - WRITE_KEY_TTL_MS
	handle.db
		.prepare(
			`DELETE FROM write_keys WHERE created_at < ? AND COALESCE(json_extract(CASE WHEN json_valid(ack_json) THEN ack_json ELSE 'null' END,'$.automationCleanupPending'),0) <> 1`,
		)
		.run(cutoff)
}
