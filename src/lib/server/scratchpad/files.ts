import type { Dirent } from "node:fs"
import { appendFile, mkdir, open, readdir, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { errorCode } from "@clara/shared"
import { DEFAULT_READ_LIMIT } from "./constants"
import { resolveScratchpadPath, scratchpadRoot } from "./paths"
import type { ScratchpadWriteMode } from "./types"
import { atomicWriteFile, clampInt } from "./utils"

export async function readScratchpadFile(path: string, opts: { root?: string; maxBytes?: number } = {}) {
	const target = resolveScratchpadPath(path, opts.root)
	const maxBytes = clampInt(opts.maxBytes, 1, 5_000_000, DEFAULT_READ_LIMIT)
	const info = await stat(target)
	const truncated = info.size > maxBytes
	const handle = await open(target, "r")
	let buffer: Buffer
	try {
		buffer = Buffer.alloc(Math.min(info.size, maxBytes))
		const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0)
		if (bytesRead < buffer.byteLength) buffer = buffer.subarray(0, bytesRead)
	} finally {
		await handle.close()
	}
	const content = buffer.toString("utf-8")
	return {
		path: target,
		content,
		truncated,
		bytes: info.size,
	}
}

export async function writeScratchpadFile(
	path: string,
	content: string,
	opts: { root?: string; mode?: ScratchpadWriteMode } = {},
) {
	const target = resolveScratchpadPath(path, opts.root)
	await mkdir(dirname(target), { recursive: true })
	const mode = opts.mode === "append" ? "append" : "overwrite"
	if (mode === "append") {
		await appendFile(target, content, "utf-8")
	} else {
		await atomicWriteFile(target, content)
	}
	return {
		path: target,
		bytes: Buffer.byteLength(content),
		mode,
	}
}

export async function listScratchpad(path = "", opts: { root?: string; recursive?: boolean; limit?: number } = {}) {
	const root = resolveScratchpadPath(path, opts.root)
	const base = resolve(opts.root ?? scratchpadRoot())
	const limit = clampInt(opts.limit, 1, 1000, 200)
	const results: { type: "file" | "dir"; path: string; bytes?: number; updated_at?: string }[] = []

	async function visit(dir: string) {
		let entries: Dirent[]
		try {
			entries = await readdir(dir, { withFileTypes: true })
		} catch (err: unknown) {
			if (errorCode(err) === "ENOENT") return
			throw err
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (results.length >= limit) return
			const fullPath = join(dir, entry.name)
			const relative = fullPath.slice(base.length + 1).replace(/\\/g, "/")
			if (entry.isDirectory()) {
				results.push({ type: "dir", path: relative })
				if (opts.recursive) await visit(fullPath)
			} else if (entry.isFile()) {
				const info = await stat(fullPath)
				results.push({
					type: "file",
					path: relative,
					bytes: info.size,
					updated_at: info.mtime.toISOString(),
				})
			}
		}
	}

	await visit(root)
	return results
}

export async function readScratchpadJson(path: string, opts: { root?: string } = {}): Promise<unknown> {
	try {
		const { content } = await readScratchpadFile(path, { root: opts.root, maxBytes: 5_000_000 })
		return JSON.parse(content)
	} catch (err: unknown) {
		if (errorCode(err) === "ENOENT") return null
		throw err
	}
}

export async function writeScratchpadJson(path: string, value: unknown, opts: { root?: string } = {}) {
	return writeScratchpadFile(path, `${JSON.stringify(value, null, 2)}\n`, { root: opts.root, mode: "overwrite" })
}
