import { persistConversationState } from "../chat/state-engine"
import { FileChatStore, chatsDirectory } from "../chat/file-store"
import { loadProfiles, userDataDir } from "../core/users"
import { getAppHandle } from "../core/app-store"
import { authenticatedDevice } from "../mobile/access"
import type { Cookies } from "../http-kit"
import { pushStore, notificationQuery, type PushStore, type PushSubscription } from "./push-store"
import { firebaseReady, sendFirebasePush } from "./firebase"

function bindingFacts(cookies: Cookies) {
	const device = authenticatedDevice(cookies)
	return {
		cookie: cookies.get("clara_auth"),
		device: device ? { id: device.id, secret: getAppHandle().deviceSessionSecret(device.id) } : undefined,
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
	kickPushDelivery()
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
	const app = getAppHandle(),
		device = app.getDevice(deviceId)
	return device
		? [{ id: device.id, user: device.user, revoked: device.revoked, secret: app.deviceSessionSecret(device.id) }]
		: []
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
export async function deliverPush(
	store: PushStore,
	files: FileChatStore,
	send = sendFirebasePush,
	now = Date.now(),
): Promise<void> {
	const plan = store.query<{
		deliveries: { subscription: PushSubscription; messageIds: number[] }[]
		damaged: number
	}>("pending", { chatDirectory: files.directory, now })
	if (plan.damaged) console.warn("Push delivery skipped damaged subscriptions; their saved records were preserved.")
	for (const delivery of plan.deliveries) {
		for (const messageId of delivery.messageIds) {
			const subscription = store.query<PushSubscription | null>("next", {
				subscription: delivery.subscription,
				messageId,
				userId: files.userId,
				now,
				devices: deviceFacts(delivery.subscription.deviceId),
				activeAt: Date.now(),
			})
			if (!subscription) continue
			let code: string | undefined
			try {
				await send(subscription, messageId)
			} catch (cause) {
				code =
					typeof (cause as { code?: unknown })?.code === "string"
						? (cause as { code: string }).code
						: "push-delivery-failed"
			}
			// Local publication is deliberately outside the provider catch. Retrying an
			// acknowledgement must never turn an accepted send into another send.
			await persistConversationState(() => store.query("settle", { subscription, messageId, code, now }))
			if (code !== undefined) break
		}
	}
}

let timer: ReturnType<typeof setTimeout> | undefined
let scanning: Promise<void> | undefined
const deliveries = new Map<string, Promise<void>>()
let started = false
export function startPushDelivery(): void {
	if (started) return
	started = true
	kickPushDelivery()
}
function kickPushDelivery(): void {
	if (!started || scanning) return
	clearTimeout(timer)
	timer = setTimeout(() => {
		scanning = (async () => {
			if (!firebaseReady()) return
			for (const profile of await loadProfiles()) {
				if (!started) break
				if (deliveries.has(profile.id)) continue
				const work = deliverPush(
					pushStore(profile.id),
					new FileChatStore(chatsDirectory(profile.id), profile.id),
				)
					.catch(() =>
						console.warn(
							"Push delivery deferred for profile",
							profile.id,
							"Check its push.json and Notifications conversation.",
						),
					)
					.finally(() => deliveries.delete(profile.id))
				deliveries.set(profile.id, work)
			}
		})()
			.catch(() => console.warn("Push delivery deferred; profile storage is unavailable."))
			.finally(() => {
				scanning = undefined
				if (started) {
					timer = setTimeout(kickPushDelivery, 15000)
					timer.unref()
				}
			})
	}, 0)
	timer.unref()
}
export async function stopPushDelivery(): Promise<void> {
	started = false
	clearTimeout(timer)
	await scanning
	await Promise.all(deliveries.values())
}
