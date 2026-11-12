import { buildPairedDevicesStore } from "./devices-test-support"
import type { PairedDevice } from "./devices-test-support"
import type { Cookies } from "../http-kit"

export const DEVICE_COOKIE = "__Host-clara_device"
export const DEVICE_SESSION_SECONDS = 60 * 60
export const AUTH_CHALLENGE_MS = 60000
export const WEB_HANDOFF_MS = 30000
export const AUTH_DOMAIN = "clara-web-auth-v1\n"

export function beginDeviceAuthentication(
	root: string,
	input: { publicKey?: unknown; label?: unknown; pairingToken?: unknown },
	now = Date.now(),
): { id: string; message: string; expiresAt: number } {
	return buildPairedDevicesStore(root).mobileAuth("begin", input, now)
}
export function finishDeviceAuthentication(
	root: string,
	input: { id?: unknown; signature?: unknown },
	now = Date.now(),
): { handoff: string; expiresAt: number; userId: string } {
	return buildPairedDevicesStore(root).mobileAuth("finish", input, now)
}
export function redeemWebHandoff(root: string, value: unknown, cookies: Cookies, now = Date.now()): PairedDevice {
	const result = buildPairedDevicesStore(root).mobileAuth<{ device: PairedDevice; cookie: string }>(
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
export function authenticatedDevice(root: string, cookies: Cookies, now = Date.now()): PairedDevice | null {
	const cookie = cookies.get(DEVICE_COOKIE)
	if (!cookie) return null
	try {
		return buildPairedDevicesStore(root).mobileAuth("verify", { cookie }, now)
	} catch {
		return null
	}
}
export function logoutDevice(root: string, cookies: Cookies): void {
	const cookie = cookies.get(DEVICE_COOKIE)
	if (cookie) buildPairedDevicesStore(root).mobileAuth("logout", { cookie })
	cookies.delete(DEVICE_COOKIE, { path: "/" })
}

export function issuePairingToken(
	root: string,
	userId: string,
	now = Date.now(),
): { token: string; expiresAt: number } {
	return buildPairedDevicesStore(root).mobileAuth("issue", { userId }, now)
}
