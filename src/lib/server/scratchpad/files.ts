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
export function listScratchpad(path = "", opts: { root?: string; recursive?: boolean; limit?: number } = {}) {
	return scratchpadQuery<ScratchpadEntry[]>("list", path, opts.root ?? scratchpadRoot(), {
		recursive: opts.recursive,
		limit: opts.limit,
	})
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
