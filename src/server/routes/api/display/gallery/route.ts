import { error, type RequestHandler } from "$lib/server/http-kit"
import { displayGallery } from "$lib/server/display/gallery"
export const GET: RequestHandler = async ({ request, url }) => {
	try {
		return await displayGallery(request, url)
	} catch (cause) {
		if (cause && typeof cause === "object" && "status" in cause && typeof cause.status === "number")
			error(cause.status, cause instanceof Error ? cause.message : "Phone gallery unavailable")
		error(400, cause instanceof Error ? cause.message : "Phone gallery unavailable")
	}
}
