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
