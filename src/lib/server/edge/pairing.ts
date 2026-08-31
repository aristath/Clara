/**
 * One-time pairing tokens (QR pairing, M4).
 *
 * The web Connect screen is only reachable by an authenticated web session,
 * so a token minted there is bound to that session's user. The QR carries
 * the token (plus the box identity + Cloudflare endpoint); a phone that scans it
 * presents the token on `auth` and is paired to the bound user — no PIN,
 * no manual entry.
 *
 * Semantics: single-use, TTL 5 minutes, in-memory (web + pipe are the same
 * process; a box restart simply means "scan a fresh QR"). A token minted
 * later does NOT invalidate an earlier one within its TTL — the QR is
 * re-rendered with a new code on refresh anyway.
 */

import { randomBytes } from "node:crypto"

export const PAIRING_TOKEN_TTL_MS = 5 * 60_000

interface PairingTokenEntry {
	userId: string
	expiresAt: number
}

const tokens = new Map<string, PairingTokenEntry>()

function prune(now: number): void {
	for (const [token, entry] of tokens) {
		if (entry.expiresAt <= now) tokens.delete(token)
	}
}

/** Mint a token bound to [userId]. Returns the token + expiry (epoch ms). */
export function issuePairingToken(userId: string, now = Date.now()): { token: string; expiresAt: number } {
	prune(now)
	const token = randomBytes(32).toString("base64url")
	const expiresAt = now + PAIRING_TOKEN_TTL_MS
	tokens.set(token, { userId, expiresAt })
	return { token, expiresAt }
}

/**
 * Consume a token (exactly once). Returns the bound user id, or null when
 * the token is unknown, already used, or expired.
 */
export function consumePairingToken(token: string, now = Date.now()): string | null {
	const entry = tokens.get(token)
	if (!entry) return null
	tokens.delete(token) // single-use: valid or not, it's gone now
	if (entry.expiresAt <= now) return null
	return entry.userId
}

/** Test hook. */
export function _pairingTokenCount(): number {
	return tokens.size
}
