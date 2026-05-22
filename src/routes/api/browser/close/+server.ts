import { json, type RequestEvent } from "@sveltejs/kit"
import { browserClose } from "$lib/server/integrations/browser"

export async function POST({ locals }: RequestEvent) {
	await browserClose(locals.userId)
	return json({ ok: true })
}
