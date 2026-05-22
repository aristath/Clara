import { error, json, type RequestEvent } from "@sveltejs/kit"
import { browserObserve } from "$lib/server/integrations/browser"

export async function GET({ locals }: RequestEvent) {
	try {
		const observation = await browserObserve(locals.userId)
		return json(observation)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		error(500, message)
	}
}
