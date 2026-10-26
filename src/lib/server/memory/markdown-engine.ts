import { standaloneMemory } from "./user-history"
import { memoryOperation } from "./consolidation-ledger"
import { spawn } from "node:child_process"
import { join } from "node:path"
import { memoryId } from "./identity"
import { appRoot } from "../core/app-root"
import { userDataDir } from "../core/users"
import { assertRealDirectory } from "../files/atomic"

import type { MemoryValue } from "@clara/shared"
export type { MemoryValue } from "@clara/shared"

export interface MarkdownRecord {
	format?: number
	id?: string
	title?: string
	kind?: string
	created_at?: string
	updated_at?: string
	taxonomies?: Record<string, MemoryValue[]>
	links?: { relation: string; target: string }[]
	sources?: Record<string, unknown>[]
	extra?: Record<string, unknown>
	body?: string
}

export interface EngineDiagnostic {
	path: string
	code: string
	message: string
}
export interface EngineDocument {
	requested_id?: string
	record: MarkdownRecord & { id: string; created_at: string; updated_at: string }
	path: string
	hash: string
	diagnostics?: EngineDiagnostic[]
}
export interface EngineReceipt {
	id: string
	path: string
	hash?: string
	warnings?: string[]
	diagnostics?: EngineDiagnostic[]
}
export interface EngineVocabulary {
	names: string[]
	revision: string
	diagnostics?: EngineDiagnostic[]
}
export interface EnginePage {
	offset?: number
	limit?: number
}
export interface EngineFilter {
	taxonomy: string
	op:
		| "eq"
		| "ne"
		| "exists"
		| "not_exists"
		| "contains"
		| "gt"
		| "gte"
		| "lt"
		| "lte"
		| "overlaps"
		| "before"
		| "after"
	value?: MemoryValue
}
export interface EngineQuery extends EnginePage {
	all?: EngineFilter[]
	any?: EngineFilter[]
	ids?: string[]
	kind?: string
	text?: string
	sort?: { field: string; desc?: boolean }[]
	include_uncertain?: boolean
}
export interface EngineHit {
	id: string
	title?: string
	kind?: string
	path: string
	hash: string
	excerpt: string
	body_start_line: number
	body_end_line: number
	sources?: Record<string, unknown>[]
	matches?: { taxonomy: string; op: string; certainty: string }[]
	certainty: string
	score?: number
}
export interface EngineResults {
	items: EngineHit[]
	total: number
	next_offset?: number
	uncertain_excluded?: number
	diagnostics?: EngineDiagnostic[]
	mode: string
	exhaustive: boolean
	degraded?: string[]
}
export interface EngineRecall extends EnginePage {
	text: string
	vectors?: string[]
	mode?: "lexical" | "semantic" | "hybrid"
	filter?: EngineQuery
	min_similarity?: number
}
export interface EngineGraph extends EnginePage {
	id: string
	direction?: "both" | "incoming" | "outgoing"
	relation?: string
	depth?: number
}
interface GraphResult {
	nodes: string[]
	edges: { from: string; to: string; relation: string; resolved: boolean }[]
	total: number
	next_offset?: number
	diagnostics?: EngineDiagnostic[]
}
export interface EngineCommands {
	create: [MarkdownRecord, EngineReceipt]
	get: [{ id: string }, EngineDocument]
	"get-many": [{ ids: string[] }, { items: EngineDocument[]; missing?: string[]; diagnostics?: EngineDiagnostic[] }]
	update: [{ record: MarkdownRecord; expected_hash: string }, EngineReceipt]
	patch: [{ id: string; expected_hash: string; changes: Record<string, unknown> }, EngineReceipt]
	delete: [{ id: string; expected_hash: string }, EngineReceipt]
	query: [EngineQuery, EngineResults]
	search: [EngineRecall, EngineResults]
	"search-many": [{ queries: EngineRecall[] }, { results: EngineResults[]; documents: EngineDocument[] }]
	embed: [{ ids: string[] }, { results: EngineResults[]; documents: EngineDocument[] }]
	taxonomies: [undefined, EngineVocabulary]
	entries: [
		{ name: string; search?: string } & EnginePage,
		{
			items: { value: MemoryValue; count: number }[]
			total: number
			next_offset?: number
			diagnostics?: EngineDiagnostic[]
		},
	]
	links: [EngineGraph, GraphResult]
	traverse: [EngineGraph, GraphResult]
	sync: [
		undefined,
		{ files: number; parsed: number; removed: number; indexed: number; diagnostics?: EngineDiagnostic[] },
	]
	check: EngineCommands["sync"]
	rebuild: EngineCommands["sync"]
	stats: [
		undefined,
		{ records: number; files: number; taxonomies: number; links: number; diagnostics?: EngineDiagnostic[] },
	]
}
export interface EngineEmbedding {
	baseUrl: string
	model: string
	apiKey?: string
	dimensions?: number
	batchSize?: number
	chunkRunes?: number
	timeoutSeconds?: number
}

export class MemoryEngineError extends Error {
	constructor(
		message: string,
		readonly code: string,
		readonly diagnostics?: EngineDiagnostic[],
	) {
		super(message)
		this.name = "MemoryEngineError"
	}
}

/** JSON subprocess boundary. The independent Go module owns all storage and indexing. */
export class MarkdownMemoryEngine {
	constructor(
		readonly root: string,
		private readonly embedding?: EngineEmbedding,
		private readonly captureOwner?: string | (() => string),
	) {}

	async run<C extends keyof EngineCommands>(
		command: C,
		input: EngineCommands[C][0],
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<EngineCommands[C][1]> {
		const value =
			command === "create" && !(input as MarkdownRecord).id
				? { ...(input as MarkdownRecord), id: memoryId() }
				: input
		return memoryOperation(
			this,
			command,
			value,
			options,
			typeof this.captureOwner === "function" ? this.captureOwner() : this.captureOwner,
		)
	}

	/** Internal subprocess boundary; consolidation holds the collection lock around mutations. */
	async raw<C extends keyof EngineCommands>(
		command: C,
		input: EngineCommands[C][0],
		options: { signal?: AbortSignal; timeoutMs?: number } = {},
	): Promise<EngineCommands[C][1]> {
		options.signal?.throwIfAborted()
		const value =
			command === "create" && !(input as MarkdownRecord).id
				? { ...(input as MarkdownRecord), id: memoryId() }
				: input
		let payload = value === undefined ? undefined : JSON.stringify(value)
		if (command === "search" || command === "search-many" || command === "embed") {
			const ids =
				command === "embed"
					? (input as { ids: string[] }).ids
					: (
							await this.raw(
								"query",
								{
									...(command === "search" ? (input as EngineRecall).filter : {}),
									limit: Number.MAX_SAFE_INTEGER,
									offset: 0,
								},
								options,
							)
						).items.map((hit) => hit.id)
			const docs = await this.raw("get-many", { ids }, options)
			const bodies = Object.fromEntries(
				docs.items.map((doc) => [
					doc.record.id,
					{ hash: doc.hash, text: standaloneMemory(doc.record.body ?? "")?.text ?? doc.record.body ?? "" },
				]),
			)
			payload = JSON.stringify({
				queries:
					command === "search"
						? [input]
						: command === "search-many"
							? (input as { queries: EngineRecall[] }).queries
							: [],
				bodies,
			})
		}
		assertRealDirectory(this.root)
		const args = ["-root", this.root]
		// Do not inherit embedding environment defaults into deterministic operations.
		const env = {
			...process.env,
			MEMORY_EMBEDDING_BASE: "",
			MEMORY_EMBEDDING_MODEL: "",
			MEMORY_EMBEDDING_API_KEY: "",
		}
		if (
			this.embedding &&
			((command === "search" && (input as EngineRecall).mode !== "lexical") ||
				command === "search-many" ||
				command === "embed")
		) {
			const e = this.embedding
			args.push("-embedding-base", e.baseUrl, "-embedding-model", e.model)
			for (const [flag, value] of [
				["dimensions", e.dimensions],
				["batch-size", e.batchSize],
				["chunk-runes", e.chunkRunes],
				["timeout", e.timeoutSeconds],
			] as const) {
				if (value !== undefined) args.push(`-embedding-${flag}`, String(value))
			}
			env.MEMORY_EMBEDDING_API_KEY = e.apiKey ?? ""
		}
		args.push(command === "search" ? "search-many" : command)
		const binary = join(appRoot(), ".bin", "memory")
		return new Promise((resolve, reject) => {
			const child = spawn(binary, args, { env, stdio: ["pipe", "pipe", "pipe"] })
			const stdout: Buffer[] = [],
				stderr: Buffer[] = []
			let failure: Error | undefined
			let forceKill: ReturnType<typeof setTimeout> | undefined
			const abort = () => {
				const reason: unknown = options.signal?.aborted ? options.signal.reason : undefined
				failure =
					reason instanceof Error
						? reason
						: new Error(
								options.signal?.aborted
									? "Memory engine operation aborted"
									: "Memory engine operation timed out",
							)
				child.kill("SIGTERM")
				forceKill ??= setTimeout(() => child.kill("SIGKILL"), 2000)
				forceKill.unref()
			}
			const timer = setTimeout(abort, options.timeoutMs ?? 120_000)
			timer.unref()
			options.signal?.addEventListener("abort", abort, { once: true })
			if (options.signal?.aborted) abort()
			child.stdout.on("data", (data: Buffer) => stdout.push(data))
			child.stderr.on("data", (data: Buffer) => stderr.push(data))
			child.stdin.on("error", (error: NodeJS.ErrnoException) => {
				if (error.code !== "EPIPE") failure ??= error
			})
			child.on("error", (error: NodeJS.ErrnoException) => {
				failure =
					error.code === "ENOENT" ? new Error("Memory engine is missing; run npm run memory:build") : error
			})
			child.on("close", (code) => {
				clearTimeout(timer)
				if (forceKill) clearTimeout(forceKill)
				options.signal?.removeEventListener("abort", abort)
				if (failure) return reject(failure)
				try {
					if (code !== 0) {
						const result = JSON.parse(Buffer.concat(stderr).toString("utf8")) as {
							error: string
							message: string
							diagnostics?: EngineDiagnostic[]
						}
						return reject(new MemoryEngineError(result.message, result.error, result.diagnostics))
					}
					const parsed = JSON.parse(Buffer.concat(stdout).toString("utf8")) as { results?: unknown[] }
					resolve((command === "search" ? parsed.results?.[0] : parsed) as EngineCommands[C][1])
				} catch (error) {
					reject(new Error(`Memory engine returned invalid JSON (exit ${code})`, { cause: error }))
				}
			})
			child.stdin.end(payload)
		})
	}
}

/** Callers never supply an arbitrary collection directory through model-facing tools. */
export function userMemoryEngine(embedding?: EngineEmbedding): MarkdownMemoryEngine {
	return new MarkdownMemoryEngine(join(userDataDir(), "memories"), embedding)
}
