/// <reference lib="webworker" />
import { initializeApp } from "firebase/app"
import { getMessaging, onBackgroundMessage } from "firebase/messaging/sw"
import settings from "../../../../data/firebase.json"

export function startNotificationWorker(conversationPath: string) {
	const worker = globalThis as unknown as ServiceWorkerGlobalScope
	// Register before FCM's handler so a click always opens the saved conversation on this origin.
	worker.addEventListener("notificationclick", (event) => {
		event.stopImmediatePropagation()
		event.notification.close()
		event.waitUntil(
			(async () => {
				const url = new URL(conversationPath, worker.location.origin).href
				await worker.clients.openWindow(url)
			})(),
		)
	})
	if (settings.web.apiKey && settings.web.appId && settings.web.projectId && settings.web.messagingSenderId) {
		// FCM awaits this callback at runtime, although its public NextFn type returns void.
		// eslint-disable-next-line @typescript-eslint/no-misused-promises
		onBackgroundMessage(getMessaging(initializeApp(settings.web)), async ({ data }) => {
			if (!data?.id || !data.binding) return
			// Expired sessions, logout, profile changes and revoked devices cannot display stale pushes.
			const response = await fetch(
				`/api/push/subscriptions?id=${encodeURIComponent(data.id)}&binding=${encodeURIComponent(data.binding)}`,
				{ credentials: "same-origin", cache: "no-store" },
			)
			if (!response.ok || !((await response.json()) as { active: boolean }).active) return
			await worker.registration.showNotification("Clara", {
				body: "You have a new notification in Clara.",
				tag: data.tag,
				icon: "/favicon.svg",
			})
		})
	}
}
