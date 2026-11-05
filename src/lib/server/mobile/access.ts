import { getAppHandle } from "../core/app-store"
import { mobileAuthCall } from "../core/auth-engine"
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
	return mobileAuthCall("begin", input, now)
}
export function finishDeviceAuthentication(
	input: { id?: unknown; signature?: unknown },
	now = Date.now(),
): { handoff: string; expiresAt: number; userId: string } {
	return getAppHandle().mobileAuth("finish", input, now)
}
export function redeemWebHandoff(value: unknown, cookies: Cookies, now = Date.now()): PairedDevice {
	const result = getAppHandle().mobileAuth<{ device: PairedDevice; cookie: string }>(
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
export function authenticatedDevice(cookies: Cookies, now = Date.now()): PairedDevice | null {
	const cookie = cookies.get(DEVICE_COOKIE)
	if (!cookie) return null
	try {
		return getAppHandle().mobileAuth("verify", { cookie }, now)
	} catch {
		return null
	}
}
/** A validated notification binding, derived by the credential owner without exporting its key. */
export function authenticatedDeviceBinding(cookies: Cookies): (PairedDevice & { binding: string }) | null {
	const cookie = cookies.get(DEVICE_COOKIE)
	if (!cookie) return null
	try {
		return getAppHandle().mobileAuth("verifyBinding", { cookie })
	} catch {
		return null
	}
}
export function logoutDevice(cookies: Cookies): void {
	const cookie = cookies.get(DEVICE_COOKIE)
	if (cookie) getAppHandle().mobileAuth("logout", { cookie })
	cookies.delete(DEVICE_COOKIE, { path: "/" })
}
