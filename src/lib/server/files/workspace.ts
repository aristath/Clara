import { createReadStream } from "node:fs"
import { randomUUID } from "node:crypto"
import { open, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { WorkspaceFileContent, WorkspaceFileEntry, WorkspaceFileList } from "@clara/shared"
import { CLARA_DIR } from "../core/paths.ts"
import { currentUserId } from "../core/users.ts"
import { workspaceQuery, workspaceRequest } from "./workspace-engine.ts"

export type { WorkspaceFileContent, WorkspaceFileEntry } from "@clara/shared"

// Files remains one shared root. Each request carries its authenticated profile.
export function workspaceFileRoot(): string {
	return CLARA_DIR
}
async function query<T>(op: string, path: string, options: Record<string, unknown> = {}): Promise<T> {
	const request: Record<string, unknown> = {
		...options,
		op,
		root: workspaceFileRoot(),
		userId: currentUserId(),
		path: String(path ?? ""),
	}
	return workspaceRequest<T>(request)
}
async function mutate<T>(op: string, path: string, options: Record<string, unknown> = {}): Promise<T> {
	const before = await query<unknown>("prepare-mutation", path, { ...options, action: op })
	return query<T>(op, path, { ...options, before })
}
export async function listWorkspaceFiles(path = ""): Promise<WorkspaceFileList> {
	const listing = await query<WorkspaceFileList>("list", path)
	// Preserve the host's existing localeCompare ordering.
	listing.entries.sort((a, b) => {
		if ((a.type === "dir") !== (b.type === "dir")) return a.type === "dir" ? -1 : 1
		return a.name.localeCompare(b.name)
	})
	return listing
}
export async function readWorkspaceFile(path: string, opts: { maxBytes?: number } = {}): Promise<WorkspaceFileContent> {
	return query("read", path, { maxBytes: opts.maxBytes })
}
export async function writeWorkspaceTextFile(path: string, content: string): Promise<WorkspaceFileEntry> {
	return writeWorkspaceBytes(path, content, false)
}
export async function createWorkspaceTextFile(path: string, content: string): Promise<WorkspaceFileEntry> {
	return writeWorkspaceBytes(path, content, true)
}
export async function writeWorkspaceBinaryFile(path: string, content: Buffer): Promise<WorkspaceFileEntry> {
	return writeWorkspaceBytes(path, content, false)
}
export async function createWorkspaceBinaryFile(path: string, content: Buffer): Promise<WorkspaceFileEntry> {
	return writeWorkspaceBytes(path, content, true)
}
async function writeWorkspaceBytes(
	path: string,
	content: string | Buffer,
	create: boolean,
): Promise<WorkspaceFileEntry> {
	const { absolutePath } = await query<{ absolutePath: string }>("prepare-write", path)
	// Keep bytes out of the JSON pipe; Go authorizes the destination and reads
	// its resulting metadata while Node transfers the caller's content.
	await writeFile(absolutePath, content, create ? { flag: "wx" } : undefined)
	return query("entry", path)
}
/** Pump Node's incoming stream without buffering the complete upload. */
export async function createWorkspaceStreamFile(
	path: string,
	content: AsyncIterable<Buffer | Uint8Array>,
): Promise<WorkspaceFileEntry> {
	const { absolutePath } = await query<{ absolutePath: string }>("prepare-write", path)
	const temporary = join(dirname(absolutePath), `.${basename(absolutePath)}.upload-${randomUUID()}`)
	const handle = await open(temporary, "wx")
	try {
		for await (const chunk of content) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
			let offset = 0
			while (offset < buffer.byteLength) {
				const { bytesWritten } = await handle.write(buffer, offset, buffer.byteLength - offset)
				offset += bytesWritten
			}
		}
		await handle.sync()
		await handle.close()
		return await query("publish-stream", path, { stagedPath: temporary })
	} finally {
		await handle.close().catch(() => undefined)
		await unlink(temporary).catch(() => undefined)
	}
}
export async function createWorkspaceDirectory(path: string): Promise<WorkspaceFileEntry> {
	return query("mkdir", path)
}
export async function renameWorkspacePath(path: string, nextPath: string): Promise<WorkspaceFileEntry> {
	return mutate("rename", path, { nextPath: String(nextPath ?? "") })
}
export async function deleteWorkspacePath(path: string): Promise<{ path: string }> {
	return mutate("delete", path)
}
export async function openWorkspaceReadStream(path: string) {
	const file = await inspectWorkspaceFile(path)
	return {
		stream: createReadStream(file.absolutePath),
		sizeBytes: file.sizeBytes,
		mimeType: file.mimeType,
		filename: file.filename,
	}
}
/** The Go owner validates both the requested and canonical filesystem path. */
export async function inspectWorkspaceFile(
	path: string,
): Promise<{ path: string; absolutePath: string; filename: string; sizeBytes: number; mimeType: string }> {
	return query("inspect", path)
}
export async function publishWorkspaceStagedFile(
	path: string,
	stagedPath: string,
	opts: { overwrite: boolean; sha256: string },
): Promise<WorkspaceFileEntry> {
	return mutate("publish", path, { stagedPath, overwrite: opts.overwrite, sha256: opts.sha256 })
}
export function mimeTypeFor(path: string): string {
	return workspaceQuery<string>({ op: "mime-type", path })
}
export function cleanWorkspaceRelativePath(path: string): string {
	return workspaceQuery<string>({ op: "clean-path", path: String(path ?? "") })
}
