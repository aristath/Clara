import { initializeApp, getApps } from "firebase/app"
import { getMessaging, isSupported, onMessage, onRegistered, register, unregister } from "firebase/messaging"
import { apiUrl } from "../client"
import { clientUuid } from "@clara/shared/client-id"

const enabledKey = (userId: string) => `clara.push.enabled.${userId}`
const pendingKey = (userId: string) => `clara.push.pending.${userId}`
const changed = () => window.dispatchEvent(new Event("clara-push-status-changed"))
let workerUrl = "/app/firebase-messaging-sw.js"
let workerScope = "/app/"

/** Each UI supplies the worker it serves, while sharing registration and privacy policy. */
export function configureBrowserPushWorker(url: string, scope: string) {
	workerUrl = url
	workerScope = scope
}
export const browserPushEnabled = (userId: string) => localStorage.getItem(enabledKey(userId)) === "true"
function installationId(): string {
	let id = localStorage.getItem("clara.push.id")
	if (!id) {
		id = clientUuid()
		localStorage.setItem("clara.push.id", id)
	}
	return id
}
async function config() {
	const response = await fetch(apiUrl("/api/push/config"), { credentials: "same-origin", cache: "no-store" })
	if (!response.ok) throw new Error("Could not load notification settings. Try again.")
	const config = (await response.json()) as { web: Record<string, string>; vapidKey: string; ready: boolean }
	if (!config.ready || !config.vapidKey) throw new Error("Notifications have not been configured on Clara yet.")
	return config
}
async function subscription(method: "POST" | "DELETE", body: Record<string, unknown>) {
	const response = await fetch(apiUrl("/api/push/subscriptions"), {
		method,
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(30_000),
	})
	if (!response.ok) throw new Error("Could not save notification settings. Try again when Clara is reachable.")
}
let syncing: Promise<void> | undefined
let syncingUserId: string | undefined
let stopForeground: (() => void) | undefined
export function syncBrowserPush(userId: string): Promise<void> {
	if (syncing)
		return syncingUserId === userId ? syncing : syncing.catch(() => undefined).then(() => syncBrowserPush(userId))
	syncingUserId = userId
	syncing = (async () => {
		if (!(await isSupported()) || Notification.permission !== "granted")
			throw new Error("Allow notifications in this browser first.")
		const settings = await config()
		const app = getApps().find((app) => app.name === "clara-push") ?? initializeApp(settings.web, "clara-push")
		const messaging = getMessaging(app)
		const serviceWorkerRegistration = await navigator.serviceWorker.register(workerUrl, {
			scope: workerScope,
			type: "module",
		})
		await navigator.serviceWorker.ready
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				off()
				reject(new Error("Notification registration is taking longer than expected. Try again."))
			}, 45_000)
			const off = onRegistered(messaging, (fid) => {
				void subscription("POST", { id: installationId(), fid, platform: "web", userId })
					.then(() => {
						localStorage.setItem(enabledKey(userId), "true")
						localStorage.removeItem(pendingKey(userId))
						changed()
						resolve()
					})
					.catch(reject)
					.finally(() => {
						clearTimeout(timer)
						off()
					})
			})
			void register(messaging, { vapidKey: settings.vapidKey, serviceWorkerRegistration }).catch(
				(error: unknown) => {
					clearTimeout(timer)
					off()
					reject(error instanceof Error ? error : new Error("Could not register notifications. Try again."))
				},
			)
		})
		stopForeground?.()
		stopForeground = onMessage(messaging, ({ data }) => {
			if (!data?.id || !data.binding || !browserPushEnabled(userId) || Notification.permission !== "granted")
				return
			void fetch(
				apiUrl(
					`/api/push/subscriptions?id=${encodeURIComponent(data.id)}&binding=${encodeURIComponent(data.binding)}`,
				),
				{ credentials: "same-origin", cache: "no-store" },
			)
				.then(async (response) => {
					if (response.ok && ((await response.json()) as { active: boolean }).active)
						await serviceWorkerRegistration.showNotification("Clara", {
							body: "You have a new notification in Clara.",
							tag: data.tag,
							icon: "/favicon.svg",
						})
				})
				.catch(() => console.warn("Notification display deferred; the message remains saved in Clara."))
		})
	})().finally(() => {
		syncing = undefined
	})
	return syncing
}
export async function enableBrowserPush(
	userId: string,
	permissionRequest?: Promise<NotificationPermission>,
): Promise<void> {
	if (!("Notification" in window) || !window.isSecureContext)
		throw new Error("Open Clara over HTTPS to enable browser notifications.")
	// Ask directly from the user's click, before network requests can consume the browser gesture.
	if ((await (permissionRequest ?? Notification.requestPermission())) !== "granted")
		throw new Error("Notifications are blocked. Allow them in this site's browser settings to continue.")
	if (!(await isSupported())) throw new Error("This browser does not support push notifications.")
	localStorage.setItem(pendingKey(userId), "true")
	window.dispatchEvent(new Event("clara-push-preferences-changed"))
	changed()
	await syncBrowserPush(userId)
}
export async function disableBrowserPush(userId: string): Promise<void> {
	await syncing?.catch(() => undefined)
	await subscription("DELETE", { id: installationId(), userId })
	const app = getApps().find((app) => app.name === "clara-push")
	localStorage.removeItem(enabledKey(userId))
	localStorage.removeItem(pendingKey(userId))
	changed()
	stopForeground?.()
	stopForeground = undefined
	if (app) await unregister(getMessaging(app))
}
