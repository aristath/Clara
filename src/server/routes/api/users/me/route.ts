import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { currentUserProfileDetails, updateCurrentUserProfile } from "$lib/server/core/auth"
import { readJsonObjectBody } from "$lib/server/http"

export async function GET({ locals }: RequestEvent) {
	const profile = await currentUserProfileDetails(locals.userId)
	if (!profile) error(404, "Unknown user")
	return json(profile)
}

export async function PUT({ locals, request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (body.expectedUserId !== undefined && body.expectedUserId !== locals.userId)
		error(409, "Profile changed. Reload the profile before saving.")
	try {
		return json(
			await updateCurrentUserProfile(locals.userId, {
				label: body.label,
				pin: body.pin,
			}),
		)
	} catch (err) {
		const message = err instanceof Error ? err.message : "Invalid profile"
		error(message === "Unknown user" ? 404 : 400, message)
	}
}
