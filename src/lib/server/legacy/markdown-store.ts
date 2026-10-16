import { constants, openSync, closeSync, fsyncSync, fstatSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { Settings } from "$lib/types/settings"
import type { FileChatStore } from "../chat/file-store"
import { verifyContextSources } from "./context"
import { verifyAccounts } from "./accounts"
import { memoryBody, prepareMemoryCapture, type MemoryReceipt } from "./store"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { MemoryEngineError, type MarkdownRecord, type MemoryValue } from "../memory/markdown-engine"
import { assertRealDirectory } from "../files/atomic"

/** Capture policy stays in Clara; the independent engine owns Markdown publication. */
export async function saveMarkdownLegacyMemory(
	args: Record<string, unknown>,
	settings: Settings,
	files?: FileChatStore,
	signal?: AbortSignal,
): Promise<MemoryReceipt> {
	const { accounts, context, metadata, id, captureHash } = prepareMemoryCapture(args)
	const engine = markdownMemoryEngine(settings, "legacy")
	const taxonomies: Record<string, MemoryValue[]> = {}
	for (const name of ["people", "activities", "topics", "tags"] as const) {
		if (metadata[name].length) taxonomies[name] = metadata[name].map((text) => ({ type: "text", text }))
	}
	if (metadata.event_date) {
		const { start, end, description } = metadata.event_date
		taxonomies.event_time = [
			{
				type: "time",
				time: {
					description,
					...(start ? { start } : {}),
					...(end ? { end } : {}),
					...(!start && !end ? { unknown: true } : {}),
				},
			},
		]
	}
	const sources = [
		...accounts.flatMap(({ source }) => (source ? [{ ...source }] : [])),
		...context.map((source) => ({ ...source, kind: "context" })),
	]
	const fields: MarkdownRecord = {
		id,
		title: metadata.title,
		kind: "legacy-memory",
		body: memoryBody(metadata, accounts, context),
		taxonomies: Object.keys(taxonomies).length ? taxonomies : undefined,
		sources: sources.length ? sources : undefined,
		extra: { capture_sha256: captureHash },
	}
	const existing = async (): Promise<MemoryReceipt | null> => {
		let document
		try {
			document = await engine.run("get", { id }, { signal })
		} catch (error) {
			if (error instanceof MemoryEngineError && error.code === "not_found") return null
			throw error
		}
		const { format, created_at, updated_at, ...saved } = document.record
		// Compare complete derived content and testimony, not just the original capture digest.
		const expected = JSON.parse(JSON.stringify(fields)) as unknown
		if (format !== 1 || !isDeepStrictEqual(saved, expected))
			throw new Error("Capture already exists with different or edited content; it will not be overwritten")
		const path = join(engine.root, document.path)
		// Finish the durability boundary if publication preceded an interrupted acknowledgment.
		assertRealDirectory(dirname(path))
		const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		try {
			if (!fstatSync(file).isFile()) throw new Error("Memory record must be a regular file")
			fsyncSync(file)
		} finally {
			closeSync(file)
		}
		const directory = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY)
		try {
			fsyncSync(directory)
		} finally {
			closeSync(directory)
		}
		void updated_at
		return { id, title: metadata.title, path, recorded_at: created_at, replayed: true }
	}
	const replay = await existing()
	if (replay) return replay
	verifyAccounts(accounts, files)
	verifyContextSources(context, files)
	const recorded = new Date().toISOString()
	try {
		const receipt = await engine.run("create", { ...fields, created_at: recorded }, { signal })
		return {
			id,
			title: metadata.title,
			path: join(engine.root, receipt.path),
			recorded_at: recorded,
			replayed: false,
			...(receipt.warnings?.length ? { warnings: receipt.warnings } : {}),
		}
	} catch (error) {
		if (signal?.aborted) throw error
		const winner = await existing()
		if (winner) return winner
		throw error
	}
}
