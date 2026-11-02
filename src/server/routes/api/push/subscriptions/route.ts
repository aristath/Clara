import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { pushBinding, registerPush, removePush, activePushSubscription } from "$lib/server/notifications/push"
import { pushStore } from "$lib/server/notifications/push-store"

export const GET: RequestHandler = ({ locals, cookies, url }) => {
	const { binding } = pushBinding(cookies)
	const id = url.searchParams.get("id")
	const expectedBinding = url.searchParams.get("binding")
	return json(
		{
			active: pushStore(locals.userId)
				.read()
				.some(
					(row) =>
						row.id === id &&
						row.binding === binding &&
						(!expectedBinding || row.binding === expectedBinding) &&
						activePushSubscription(row, locals.userId),
				),
		},
		{ headers: { "Cache-Control": "no-store" } },
	)
}
export const POST: RequestHandler = async ({ locals, cookies, request }) => {
	const subscription = await registerPush(locals.userId, await readJsonObjectBody(request), cookies)
	return json({ id: subscription.id, binding: subscription.binding }, { headers: { "Cache-Control": "no-store" } })
}
export const DELETE: RequestHandler = async ({ locals, cookies, request }) => {
	const body = await readJsonObjectBody(request)
	if (typeof body.id !== "string") error(400, "Installation ID is required")
	if (body.userId !== undefined && body.userId !== locals.userId) error(409, "The signed-in profile changed")
	removePush(locals.userId, body.id, cookies)
	return json({ ok: true })
}
