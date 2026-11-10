import { CLARA_DIR } from "../core/paths"
import { buildPairedDevicesStore } from "./devices"

export const PAIRING_TOKEN_TTL_MS = 5 * 60_000
export function issuePairingToken(userId: string, now = Date.now()): { token: string; expiresAt: number } {
	return buildPairedDevicesStore(CLARA_DIR).mobileAuth("issue", { userId }, now)
}
export function consumePairingToken(token: string, now = Date.now()): string | null {
	return buildPairedDevicesStore(CLARA_DIR).mobileAuth("consume", { token }, now)
}
/** Test hook. */
export function _pairingTokenCount(): number {
	return buildPairedDevicesStore(CLARA_DIR).mobileAuth("count", {})
}
