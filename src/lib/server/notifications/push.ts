import { createHash } from "node:crypto"
import { FileChatStore, chatsDirectory } from "../chat/file-store"
import { loadProfiles } from "../core/users"
import { getAppHandle } from "../core/app-store"
import { authenticatedDevice } from "../mobile/access"
import type { Cookies } from "../http-kit"
import { error } from "../http-kit"
import { pushStore, type PushStore, type PushSubscription } from "./push-store"
import { firebaseReady, sendFirebasePush } from "./firebase"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "./constants"

const digest = (value: string) => createHash("sha256").update(value).digest("hex")
export function pushBinding(cookies: Cookies): Pick<PushSubscription, "binding" | "deviceId" | "expiresAt"> {
	const device = authenticatedDevice(cookies)
	if (device) return { binding: digest(getAppHandle().deviceSessionSecret(device.id)!), deviceId: device.id }
	const cookie = cookies.get("clara_auth")
	if (!cookie) error(401, "Sign in to enable notifications")
	return { binding: digest(cookie), expiresAt: Number(cookie.split(".")[1]) }
}
export async function registerPush(
	userId: string,
	input: Record<string, unknown>,
	cookies: Cookies,
): Promise<PushSubscription> {
	if (typeof input.id !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(input.id)) error(400, "Invalid installation ID")
	if (typeof input.fid !== "string" || !/^[a-zA-Z0-9_-]{10,200}$/.test(input.fid))
		error(400, "Invalid Firebase installation ID")
	if (input.platform !== "android" && input.platform !== "web") error(400, "Invalid notification platform")
	if (input.platform === "web" && input.userId !== userId)
		error(409, "The signed-in profile changed. Enable notifications again.")
	const binding = pushBinding(cookies)
	if (input.platform === "android" && !binding.deviceId) error(403, "Pair Android before enabling notifications")
	const id = digest(input.id)
	// Moving the same browser/phone to another profile must stop its previous subscription.
	for (const profile of await loadProfiles()) {
		if (profile.id === userId) continue
		const store = pushStore(profile.id)
		if (store.read().some((row) => row.id === id || row.fid === input.fid))
			store.update((rows) => rows.filter((row) => row.id !== id && row.fid !== input.fid))
	}
	const store = pushStore(userId)
	let subscription!: PushSubscription
	store.update((rows) => {
		const prior = rows.find((row) => row.id === id && row.binding === binding.binding)
		const files = new FileChatStore(chatsDirectory(userId), userId)
		const afterId =
			prior?.afterId ??
			files.messages(SYSTEM_NOTIFICATIONS_SESSION_ID).reduce((id, message) => Math.max(id, message.id), 0)
		subscription = {
			id,
			fid: input.fid as string,
			platform: input.platform as "web" | "android",
			...binding,
			afterId,
			failures: 0,
			retryAt: 0,
		}
		return [...rows.filter((row) => row.id !== id && row.fid !== input.fid), subscription]
	})
	kickPushDelivery()
	return subscription
}
export function removePush(userId: string, id: string, cookies: Cookies): void {
	const binding = pushBinding(cookies)
	pushStore(userId).update((rows) => rows.filter((row) => row.id !== digest(id) || row.binding !== binding.binding))
}
export function removeBrowserPushOnLogout(userId: string, cookies: Cookies): void {
	const cookie = cookies.get("clara_auth")
	if (!cookie) return
	const store = pushStore(userId)
	if (store.read().some((row) => row.binding === digest(cookie)))
		store.update((rows) => rows.filter((row) => row.binding !== digest(cookie)))
}
export function activePushSubscription(row: PushSubscription, userId: string, now = Date.now()): boolean {
	if (row.expiresAt !== undefined && row.expiresAt <= now) return false
	if (row.deviceId !== undefined) {
		const device = getAppHandle().getDevice(row.deviceId)
		return (
			!!device &&
			!device.revoked &&
			device.user === userId &&
			row.binding === digest(getAppHandle().deviceSessionSecret(device.id) ?? "")
		)
	}
	return true
}

export async function deliverPush(
	store: PushStore,
	files: FileChatStore,
	send = sendFirebasePush,
	active = (row: PushSubscription) => activePushSubscription(row, files.userId),
	now = Date.now(),
): Promise<void> {
	const messages = files
		.messages(SYSTEM_NOTIFICATIONS_SESSION_ID)
		.filter((m) => m.role === "assistant" && m.state === "final")
	for (const snapshot of store.read()) {
		if (snapshot.retryAt > now) continue
		for (const message of messages.filter((m) => m.id > snapshot.afterId).sort((a, b) => a.id - b.id)) {
			const row = store
				.read()
				.find((row) => row.id === snapshot.id && row.binding === snapshot.binding && row.fid === snapshot.fid)
			if (!row || row.afterId >= message.id) continue
			if (!active(row)) {
				store.update((rows) => rows.filter((item) => item.id !== row.id || item.binding !== row.binding))
				break
			}
			try {
				await send(row, message.id)
				store.update((rows) =>
					rows.map((item) =>
						item.id === row.id && item.binding === row.binding && item.fid === row.fid
							? {
									...item,
									afterId: Math.max(item.afterId, message.id),
									failures: 0,
									retryAt: 0,
									lastError: undefined,
								}
							: item,
					),
				)
			} catch (cause) {
				const code =
					typeof (cause as { code?: unknown })?.code === "string"
						? (cause as { code: string }).code
						: "push-delivery-failed"
				const invalid = [
					"messaging/registration-token-not-registered",
					"messaging/invalid-registration-token",
					"messaging/installation-not-registered",
				].includes(code)
				store.update((rows) =>
					invalid
						? rows.filter(
								(item) => item.id !== row.id || item.fid !== row.fid || item.binding !== row.binding,
							)
						: rows.map((item) =>
								item.id === row.id && item.fid === row.fid && item.binding === row.binding
									? {
											...item,
											failures: item.failures + 1,
											retryAt: now + Math.min(900_000, 15_000 * 2 ** Math.min(item.failures, 6)),
											lastError: code,
										}
									: item,
							),
				)
				break
			}
		}
	}
}

let timer: ReturnType<typeof setTimeout> | undefined
let running: Promise<void> | undefined
let started = false
export function startPushDelivery(): void {
	if (started) return
	started = true
	kickPushDelivery()
}
function kickPushDelivery(): void {
	if (!started || running) return
	clearTimeout(timer)
	timer = setTimeout(() => {
		running = (async () => {
			if (!firebaseReady()) return
			for (const profile of await loadProfiles()) {
				if (!started) break
				try {
					const store = pushStore(profile.id)
					if (store.read().length)
						await deliverPush(store, new FileChatStore(chatsDirectory(profile.id), profile.id))
				} catch {
					console.warn(
						"Push delivery deferred for profile",
						profile.id,
						"Check its push.json and Notifications conversation.",
					)
				}
			}
		})()
			.catch(() => console.warn("Push delivery deferred; profile storage is unavailable."))
			.finally(() => {
				running = undefined
				if (started) {
					timer = setTimeout(kickPushDelivery, 15_000)
					timer.unref()
				}
			})
	}, 0)
	timer.unref()
}
export async function stopPushDelivery(): Promise<void> {
	started = false
	clearTimeout(timer)
	await running
}
