import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { cert, getApps, initializeApp } from "firebase-admin/app"
import { getMessaging, type Message } from "firebase-admin/messaging"
import { appRoot } from "../core/app-root"
import type { PushSubscription } from "./push-store"

export const firebaseCredentialPath = () => join(homedir(), ".config", "clara", "firebase-service-account.json")
export function firebaseConfig() {
	return JSON.parse(readFileSync(join(appRoot(), "data", "firebase.json"), "utf8")) as {
		web: { apiKey: string; authDomain: string; projectId: string; messagingSenderId: string; appId: string }
		vapidKey: string
	}
}
export function firebaseReady(): boolean {
	return existsSync(firebaseCredentialPath())
}
export function pushMessage(subscription: PushSubscription, messageId: number): Message {
	const tag = `clara-${messageId}`
	return {
		fid: subscription.fid,
		// Message content stays on Core. Firebase only transports this generic alert.
		data: {
			title: "Clara",
			body: "You have a new notification in Clara.",
			messageId: String(messageId),
			id: subscription.id,
			binding: subscription.binding,
			url: "/app/chat?session=system_notifications",
			tag,
		},
		...(subscription.platform === "android"
			? { android: { priority: "high" as const, ttl: 86_400_000 } }
			: { webpush: { headers: { TTL: "86400", Urgency: "high" } } }),
	}
}
export async function sendFirebasePush(subscription: PushSubscription, messageId: number): Promise<void> {
	const config = firebaseConfig()
	let app = getApps().find((app) => app.name === "clara-notifications")
	if (!app) {
		const serviceAccount = JSON.parse(readFileSync(firebaseCredentialPath(), "utf8")) as {
			project_id: string
			private_key: string
			client_email: string
		}
		if (serviceAccount.project_id !== config.web.projectId) throw new Error("firebase-project-mismatch")
		app = initializeApp(
			{
				credential: cert({
					projectId: serviceAccount.project_id,
					privateKey: serviceAccount.private_key,
					clientEmail: serviceAccount.client_email,
				}),
				projectId: config.web.projectId,
			},
			"clara-notifications",
		)
	}
	await getMessaging(app).send(pushMessage(subscription, messageId))
}
