import { chatsDirectory } from "../chat/file-store"
import { loadProfiles, userDataDir } from "../core/users"
import { getAppHandle } from "../core/app-store"
import { authenticatedDeviceBinding } from "../mobile/access"
import type { Cookies } from "../http-kit"
import { pushStore, notificationQuery, type PushSubscription } from "./push-store"
import { wakePushDelivery } from "./runtime"
export { startPushDelivery, stopPushDelivery } from "./runtime"

function bindingFacts(cookies: Cookies) {
	const device = authenticatedDeviceBinding(cookies)
	return {
		cookie: cookies.get("clara_auth"),
		device: device ?? undefined,
	}
}
export function pushBinding(cookies: Cookies): Pick<PushSubscription, "binding" | "deviceId" | "expiresAt"> {
	return notificationQuery({ command: "binding", ...bindingFacts(cookies) })
}
export async function registerPush(
	userId: string,
	input: Record<string, unknown>,
	cookies: Cookies,
): Promise<PushSubscription> {
	const profiles = (await loadProfiles()).map((profile) => userDataDir(profile.id))
	const subscription = pushStore(userId).query<PushSubscription>("register", {
		input,
		userId,
		...bindingFacts(cookies),
		profiles,
		chatDirectory: chatsDirectory(userId),
	})
	wakePushDelivery()
	return subscription
}
export function removePush(userId: string, id: string, cookies: Cookies): void {
	pushStore(userId).query("remove", { id, binding: pushBinding(cookies).binding })
}
export function removeBrowserPushOnLogout(userId: string, cookies: Cookies): void {
	const cookie = cookies.get("clara_auth")
	if (cookie) pushStore(userId).query("remove", { logout: true, cookie })
}
function deviceFacts(deviceId?: number) {
	if (deviceId === undefined) return []
	const device = getAppHandle().deviceBinding(deviceId)
	return device ? [device] : []
}
export function pushSubscriptionActive(
	userId: string,
	id: string | null,
	binding: string,
	expectedBinding: string | null,
): boolean {
	const store = pushStore(userId)
	const subscription = store.read().find((row) => row.id === id)
	return store.query("status", {
		id,
		binding,
		expectedBinding,
		userId,
		now: Date.now(),
		devices: deviceFacts(subscription?.deviceId),
	})
}
