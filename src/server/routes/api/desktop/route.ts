import { json, type RequestEvent } from "$lib/server/http-kit"
import { desktopConfig } from "$lib/server/desktop/config"

export function GET({ locals }: RequestEvent) {
	return json({ available: desktopConfig(locals.userId) !== null })
}
