import { json } from "$lib/server/http-kit"
import { firebaseConfig, firebaseReady } from "$lib/server/notifications/firebase"

export const GET = () => {
	const config = firebaseConfig()
	return json({ ...config, ready: firebaseReady() }, { headers: { "Cache-Control": "no-store" } })
}
