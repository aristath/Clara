import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { basename } from "node:path"
import { createWorkspaceBinaryFile } from "$lib/server/files/workspace"

export async function POST({ request }: RequestEvent) {
	const form = await request.formData()
	const rawPath = form.get("path")
	const path = typeof rawPath === "string" ? rawPath : ""
	const files = form.getAll("files").filter((item): item is File => item instanceof File)
	if (files.length === 0) error(400, "files are required")
	const saved = []
	for (const file of files) {
		const buffer = Buffer.from(await file.arrayBuffer())
		const targetPath = [path.replace(/\/+$/, ""), basename(file.name)].filter(Boolean).join("/")
		saved.push(await createWorkspaceBinaryFile(targetPath, buffer))
	}
	return json({ files: saved }, { status: 201 })
}
