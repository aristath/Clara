import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadAvatarRules, saveAvatarRules } from "$lib/server/avatar/rules"
import { readJsonBody } from "$lib/server/http"

export function GET() {
	return json({ rules: loadAvatarRules() })
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonBody(request)
	const rules = saveAvatarRules(body)
	return json({ ok: true, rules })
}
