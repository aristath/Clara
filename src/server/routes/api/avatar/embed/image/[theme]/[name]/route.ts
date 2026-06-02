import { readFile } from "node:fs/promises"
import { error, type RequestEvent } from "$lib/server/http-kit"
import { avatarExpressionImagePath } from "$lib/server/avatar/embed"

export async function GET({ params }: RequestEvent): Promise<Response> {
	const file = avatarExpressionImagePath(params.theme!, params.name!)
	if (!file) error(404, "Not found")
	const body = await readFile(file)
	return new Response(body, {
		headers: {
			"Content-Type": "image/png",
			"Cache-Control": "public, max-age=86400",
		},
	})
}
