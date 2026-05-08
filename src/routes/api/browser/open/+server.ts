import { error, json, type RequestEvent } from "@sveltejs/kit"
import { browserOpen } from "$lib/server/integrations/browser"
import { readOptionalJsonObjectBody } from "$lib/server/http"

export async function POST({ request, locals }: RequestEvent) {
	const body = await readOptionalJsonObjectBody(request)
	if (typeof body.url !== "string") error(400, "url must be a string")
	const url = body.url.trim()
	if (!/^https?:\/\//i.test(url)) error(400, "Expected an absolute http(s) URL")
	try {
		const observation = await browserOpen(locals.userId, url)
		return json(observation)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		error(500, message)
	}
}
