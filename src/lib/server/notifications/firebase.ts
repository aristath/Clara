import { notificationRuntime } from "./runtime"
interface FirebaseConfig {
	web: { apiKey: string; authDomain: string; projectId: string; messagingSenderId: string; appId: string }
	vapidKey: string
}
export function firebaseConfig(): FirebaseConfig {
	return notificationRuntime<{ config: FirebaseConfig }>("config").config
}
export function firebaseReady(): boolean {
	return notificationRuntime("ready")
}
