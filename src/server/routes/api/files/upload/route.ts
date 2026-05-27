import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { basename } from "node:path"
import { createWorkspaceBinaryFile } from "$lib/server/files/workspace"

export async function POST({ locals, request }: RequestEvent) {
	const form = await request.formData()
	const path = typeof form.get("path") === "string" ? String(form.get("path")) : ""
	const files = form.getAll("files").filter((item): item is File => item instanceof File)
	if (files.length === 0) error(400, "files are required")
	const saved = []
	for (const file of files) {
		const buffer = Buffer.from(await file.arrayBuffer())
		const targetPath = [path.replace(/\/+$/, ""), basename(file.name)].filter(Boolean).join("/")
		saved.push(await createWorkspaceBinaryFile(targetPath, buffer, locals.userId))
	}
	return json({ files: saved }, { status: 201 })
}
