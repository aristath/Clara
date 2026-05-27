import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import {
	createWorkspaceTextFile,
	createWorkspaceDirectory,
	deleteWorkspacePath,
	listWorkspaceFiles,
	renameWorkspacePath,
} from "$lib/server/files/workspace"

export async function GET({ locals, url }: RequestEvent) {
	try {
		return json(await listWorkspaceFiles(url.searchParams.get("path") ?? "", locals.userId))
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export async function POST({ locals, request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const action = requiredString(body.action, "action")
	try {
		if (action === "mkdir") {
			return json(await createWorkspaceDirectory(requiredString(body.path, "path"), locals.userId), { status: 201 })
		}
		if (action === "file") {
			return json(await createWorkspaceTextFile(
				requiredString(body.path, "path"),
				typeof body.content === "string" ? body.content : "",
				locals.userId,
			), { status: 201 })
		}
		if (action === "rename") {
			return json(await renameWorkspacePath(
				requiredString(body.path, "path"),
				requiredString(body.nextPath, "nextPath"),
				locals.userId,
			))
		}
		if (action === "delete") {
			return json(await deleteWorkspacePath(requiredString(body.path, "path"), locals.userId))
		}
		error(400, "Unsupported file action")
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

function requiredString(value: unknown, field: string): string {
	if (typeof value !== "string") error(400, `${field} must be a string`)
	return value
}
