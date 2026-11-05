import { getAppHandle } from "../core/app-store"
import type { PairedDevice } from "./devices"
import type { Cookies } from "../http-kit"

export const DEVICE_COOKIE = "__Host-clara_device"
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
