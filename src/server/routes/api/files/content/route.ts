import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { readWorkspaceFile, writeWorkspaceTextFile } from "$lib/server/files/workspace"

export async function GET({ locals, url }: RequestEvent) {
	try {
		return json(await readWorkspaceFile(url.searchParams.get("path") ?? "", { userId: locals.userId }))
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export async function PUT({ locals, request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.path !== "string") error(400, "path must be a string")
	if (typeof body.content !== "string") error(400, "content must be a string")
	try {
		return json(await writeWorkspaceTextFile(body.path, body.content, locals.userId))
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
