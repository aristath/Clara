import { mobileAuthCall } from "../core/auth-engine.ts"

export const PAIRING_TOKEN_TTL_MS = 5 * 60_000
export function issuePairingToken(userId: string, now = Date.now()): { token: string; expiresAt: number } {
	return mobileAuthCall("issue", { userId }, now)
}
export function consumePairingToken(token: string, now = Date.now()): string | null {
	return mobileAuthCall("consume", { token }, now)
}
/** Test hook. */
export function _pairingTokenCount(): number {
	return mobileAuthCall("count")
}
