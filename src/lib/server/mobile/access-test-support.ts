import { CLARA_DIR } from "../core/paths"
import { buildPairedDevicesStore } from "./devices"
import type { PairedDevice } from "./devices"
import type { Cookies } from "../http-kit"

export const DEVICE_COOKIE = "__Host-clara_device"
export const DEVICE_SESSION_SECONDS = 60 * 60
export const AUTH_CHALLENGE_MS = 60000
export const WEB_HANDOFF_MS = 30000
export const AUTH_DOMAIN = "clara-web-auth-v1\n"

export function beginDeviceAuthentication(
	input: { publicKey?: unknown; label?: unknown; pairingToken?: unknown },
	now = Date.now(),
): { id: string; message: string; expiresAt: number } {
	return buildPairedDevicesStore(CLARA_DIR).mobileAuth("begin", input, now)
}
export function finishDeviceAuthentication(
	input: { id?: unknown; signature?: unknown },
	now = Date.now(),
): { handoff: string; expiresAt: number; userId: string } {
	return buildPairedDevicesStore(CLARA_DIR).mobileAuth("finish", input, now)
}
export function redeemWebHandoff(value: unknown, cookies: Cookies, now = Date.now()): PairedDevice {
	const result = buildPairedDevicesStore(CLARA_DIR).mobileAuth<{ device: PairedDevice; cookie: string }>(
		"redeem",
		{ handoff: value },
		now,
	)
	cookies.set(DEVICE_COOKIE, result.cookie, {
		path: "/",
		secure: true,
		httpOnly: true,
		sameSite: "strict",
		maxAge: DEVICE_SESSION_SECONDS,
	})
	cookies.delete("clara_auth", { path: "/" })
	cookies.delete("clara_user", { path: "/" })
	return result.device
}
export { authenticatedDevice, authenticatedDeviceBinding } from "./access"
export function logoutDevice(cookies: Cookies): void {
	const cookie = cookies.get(DEVICE_COOKIE)
	if (cookie) buildPairedDevicesStore(CLARA_DIR).mobileAuth("logout", { cookie })
	cookies.delete(DEVICE_COOKIE, { path: "/" })
}
