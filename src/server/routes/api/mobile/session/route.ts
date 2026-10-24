import { redeemWebHandoff } from "$lib/server/mobile/access"
import { type RequestHandler } from "$lib/server/http-kit"

export const POST: RequestHandler = async ({ request, cookies }) => {
	const form = new URLSearchParams(await request.text())
	redeemWebHandoff(form.get("handoff"), cookies)
	return new Response(null, { status: 303, headers: { Location: "/app/chat", "Cache-Control": "no-store" } })
}
