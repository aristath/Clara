import { json } from "$lib/server/http-kit"
import { getAvatarStatus } from "$lib/server/avatar/client"

// Raw passthrough of the kiosk's current expression, in the shape the embedded
// renderer expects ({ expression, value, revision }). Falls back to idle so the
// face still renders when the kiosk is unreachable.
export async function GET(): Promise<Response> {
	try {
		return json(await getAvatarStatus())
	} catch {
		return json({ expression: "idle", value: 0, revision: 0 })
	}
}
