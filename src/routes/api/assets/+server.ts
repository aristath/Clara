import { error, json } from "@sveltejs/kit"
import type { RequestHandler } from "./$types"
import { saveUploadedAsset } from "$lib/server/assets"

export const POST: RequestHandler = async ({ request }) => {
	const form = await request.formData()
	const file = form.get("file")
	const source = form.get("source")

	if (!(file instanceof File)) error(400, "file is required")
	if (!file.type.startsWith("image/")) error(400, "Only image uploads are supported")

	const asset = await saveUploadedAsset(file, source === "camera" ? "camera" : "upload")
	return json(asset, { status: 201 })
}
