import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { listAssets, saveUploadedAsset, UnsupportedImageFormatError } from "$lib/server/chat/assets"
import { boundedQueryInteger } from "$lib/server/http"

// eslint-disable-next-line @typescript-eslint/require-await -- kept async so a thrown validation error (boundedQueryInteger) surfaces as a rejected Promise rather than a synchronous throw, preserving the direct-call contract asserted by the route tests
export const GET: RequestHandler = async ({ url }) => {
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 100, 1, 200)
	return json(listAssets(limit))
}

export const POST: RequestHandler = async ({ request }) => {
	const form = await request.formData()
	const file = form.get("file")
	const source = form.get("source")

	if (!(file instanceof File)) error(400, "file is required")
	if (!file.type.startsWith("image/")) error(400, "Only image uploads are supported")

	try {
		const asset = await saveUploadedAsset(file, source === "camera" ? "camera" : "upload")
		return json(asset, { status: 201 })
	} catch (err) {
		if (err instanceof UnsupportedImageFormatError) error(err.status, err.message)
		throw err
	}
}
