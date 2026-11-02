import { decodeGoReply } from "../core/go-engine.ts"
import { scratchpadRoot } from "./paths"
import type { ScratchpadWriteMode } from "./types"
import { scratchpadQuery, scratchpadWrite } from "./engine.ts"

interface ScratchpadWrite extends Record<string, unknown> {
	path: string
	bytes: number
	mode: ScratchpadWriteMode
}
export async function readScratchpadFile(path: string, opts: { root?: string; maxBytes?: number } = {}) {
	return scratchpadQuery<{ path: string; content: string; truncated: boolean; bytes: number }>(
		"read",
		path,
		opts.root ?? scratchpadRoot(),
		{ maxBytes: opts.maxBytes },
	)
}
export async function writeScratchpadFile(
	path: string,
	content: string,
	opts: { root?: string; mode?: ScratchpadWriteMode } = {},
) {
	if (typeof content !== "string") throw new TypeError("Scratchpad content must be a string")
	return scratchpadWrite<ScratchpadWrite>("write", path, opts.root ?? scratchpadRoot(), { content, mode: opts.mode })
}
interface ScratchpadEntry {
	type: "file" | "dir"
	path: string
	bytes?: number
	updated_at?: string
}
interface ScratchpadListing {
	base: string
	limit: number
	entries: (ScratchpadEntry & { name: string; error?: string; errno?: number })[]
}
export async function listScratchpad(path = "", opts: { root?: string; recursive?: boolean; limit?: number } = {}) {
	const listing = await scratchpadQuery<ScratchpadListing>("list", path, opts.root ?? scratchpadRoot(), {
		limit: opts.limit,
	})
	const rows: ScratchpadEntry[] = []
	async function visit(directory: ScratchpadListing) {
		for (const entry of directory.entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (rows.length >= listing.limit) return
			if (entry.error !== undefined) decodeGoReply(JSON.stringify(entry))
			const relative = entry.path.slice(listing.base.length + 1).replace(/\\/g, "/")
			rows.push(
				entry.type === "dir"
					? { type: "dir", path: relative }
					: {
							type: "file",
							path: relative,
							bytes: entry.bytes,
							updated_at: entry.updated_at,
						},
			)
			if (entry.type === "dir" && opts.recursive) {
				await visit(await scratchpadQuery<ScratchpadListing>("list", "", entry.path))
			}
		}
	}
	await visit(listing)
	return rows
}

export async function readScratchpadJson(path: string, opts: { root?: string } = {}): Promise<unknown> {
	return scratchpadQuery("read-json", path, opts.root ?? scratchpadRoot())
}
export async function writeScratchpadJson(path: string, value: unknown, opts: { root?: string } = {}) {
	// Preserve JavaScript toJSON/undefined semantics before crossing the JSON boundary.
	return scratchpadWrite<ScratchpadWrite>("write-json", path, opts.root ?? scratchpadRoot(), {
		content: JSON.stringify(value) ?? "undefined",
	})
}
