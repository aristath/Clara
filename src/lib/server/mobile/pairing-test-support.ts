import { getAppHandle } from "../core/app-store"

export const PAIRING_TOKEN_TTL_MS = 5 * 60_000
export function issuePairingToken(userId: string, now = Date.now()): { token: string; expiresAt: number } {
	return getAppHandle().mobileAuth("issue", { userId }, now)
}
export function consumePairingToken(token: string, now = Date.now()): string | null {
	return getAppHandle().mobileAuth("consume", { token }, now)
}
/** Test hook. */
export function _pairingTokenCount(): number {
	return getAppHandle().mobileAuth("count", {})
}
