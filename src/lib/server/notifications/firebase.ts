import { notificationRuntime } from "./runtime"
import { appRoot } from "../core/app-root"
import { readFirebaseConfig } from "../../../../scripts/firebase-config.ts"
interface FirebaseConfig {
	web: { apiKey: string; authDomain: string; projectId: string; messagingSenderId: string; appId: string }
	vapidKey: string
}
export function firebaseConfig(): FirebaseConfig {
	return readFirebaseConfig(appRoot())
}
export function firebaseReady(): boolean {
	return !!firebaseConfig().web.projectId && notificationRuntime<boolean>("ready")
}
