import { memoryRevisions } from "../memory/observations"
import { loadSettings } from "../core/settings"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { MarkdownMemoryStore, metadataValue, publicRecord, recordFields } from "../memory/markdown"
import { createMemoryRecord } from "../memory/records"
import { MemoryEngineError, type EngineDocument, type EngineQuery } from "../memory/markdown-engine"
import { optionalFiniteNumberArg, requiredStringArg, stringArg, type BuiltinTool, type ToolContext } from "./types"

function record(document: EngineDocument) {
	const memory = publicRecord(document)
	return { id: memory.id, content: memory.content, title: memory.title ?? "", metadata: memory.metadata ?? {} }
}
function object(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`)
	return value as Record<string, unknown>
}
function page(value: unknown, fallback: number, field: string, minimum = 1) {
	const n = optionalFiniteNumberArg(value, field) ?? fallback
	if (!Number.isSafeInteger(n) || n < minimum) throw new Error(`${field} must be an integer >= ${minimum}`)
	return n
}
const string = { type: "string", description: "" }
const metadata = { type: "object", additionalProperties: true, description: "" }
const filter = {
	type: "object",
	properties: {
		all: { type: "array", items: { type: "object" } },
		any: { type: "array", items: { type: "object" } },
		ids: { type: "array", items: { type: "string" } },
		kind: { type: "string" },
		sort: { type: "array", items: { type: "object" } },
		include_uncertain: { type: "boolean" },
	},
	additionalProperties: false,
	description: "",
}
function tool(
	name: string,
	properties: Record<string, unknown>,
	required: string[],
	execute: BuiltinTool["execute"],
): BuiltinTool {
	return {
		name,
		definition: {
			type: "function",
			function: {
				name,
				description: "",
				parameters: {
					type: "object",
					properties: Object.fromEntries(
						Object.entries(properties).map(([key, value]) => [key, structuredClone(value)]),
					),
					required,
					additionalProperties: false,
				},
			},
		},
		execute,
	}
}
function observed(
	settings: Awaited<ReturnType<typeof loadSettings>>,
	ctx: ToolContext | undefined,
	documents: EngineDocument[],
) {
	const engine = markdownMemoryEngine(settings)
	if (ctx?.sessionId)
		memoryRevisions(
			ctx.sessionId,
			engine.root,
			documents.map((d) => ({ id: d.record.id, hash: d.hash })),
		)
	return documents.map(record)
}

export const memoryTools: BuiltinTool[] = [
	tool("memory_create", { content: string, title: string, metadata }, ["content"], async (args, ctx) => {
		const settings = await loadSettings(),
			engine = markdownMemoryEngine(settings)
		const receipt = await createMemoryRecord(
			engine,
			recordFields({
				content: requiredStringArg(args.content, "content"),
				...(args.title === undefined ? {} : { title: stringArg(args.title, "title") }),
				...(args.metadata === undefined ? {} : { metadata: object(args.metadata, "metadata") }),
			}),
			{ operation_id: ctx?.invocationId },
			{ signal: ctx?.signal },
		)
		const [memory] = observed(settings, ctx, [await engine.run("get", { id: receipt.id }, { signal: ctx?.signal })])
		return { ok: true, text: "Memory saved.", data: memory }
	}),
	tool("memory_read", { id: string }, ["id"], async (args, ctx) => {
		const settings = await loadSettings(),
			engine = markdownMemoryEngine(settings)
		const [memory] = observed(settings, ctx, [
			await engine.run("get", { id: requiredStringArg(args.id, "id") }, { signal: ctx?.signal }),
		])
		return { ok: true, text: "Memory read.", data: memory }
	}),
	tool(
		"memory_search",
		{
			query: string,
			mode: { type: "string", enum: ["text", "semantic"], default: "semantic", description: "" },
			limit: { type: "integer", minimum: 1, description: "" },
		},
		["query"],
		async (args, ctx) => {
			const settings = await loadSettings(),
				engine = markdownMemoryEngine(settings)
			if (args.mode !== undefined && args.mode !== "text" && args.mode !== "semantic")
				throw new Error("mode must be text or semantic")
			const found = await engine.run(
				"search",
				{
					text: requiredStringArg(args.query, "query"),
					mode: args.mode === "text" ? "lexical" : "hybrid",
					limit: page(args.limit, 10, "limit"),
				},
				{ signal: ctx?.signal },
			)
			const documents = found.items.length
				? await engine.run("get-many", { ids: found.items.map((m) => m.id) }, { signal: ctx?.signal })
				: { items: [], missing: [], diagnostics: [] }
			return {
				ok: true,
				text: found.degraded?.length
					? `Text search fallback: ${found.degraded.join("; ")}`
					: "Matching memories. Ranked search is not exhaustive.",
				data: {
					items: observed(settings, ctx, documents.items),
					mode: found.mode === "lexical" ? "text" : "semantic",
					exhaustive: false,
					...(found.degraded?.length ? { degraded: found.degraded } : {}),
				},
			}
		},
	),
	tool(
		"memory_list",
		{
			limit: { type: "integer", minimum: 1, description: "" },
			offset: { type: "integer", minimum: 0, description: "" },
			filters: filter,
		},
		[],
		async (args, ctx) => {
			const settings = await loadSettings(),
				engine = markdownMemoryEngine(settings)
			const filters = (args.filters === undefined ? {} : object(args.filters, "filters")) as EngineQuery
			for (const key of ["all", "any"] as const)
				if (filters[key])
					filters[key] = filters[key].map((f) => ({
						...f,
						...(f.value === undefined ? {} : { value: metadataValue(f.value) ?? f.value }),
					}))
			const offset = page(args.offset, 0, "offset", 0),
				limit = page(args.limit, 20, "limit")
			const result = await engine.run(
				"query",
				{ ...filters, sort: filters.sort ?? [{ field: "id" }], limit, offset },
				{ signal: ctx?.signal },
			)
			const documents = result.items.length
				? await engine.run("get-many", { ids: result.items.map((m) => m.id) }, { signal: ctx?.signal })
				: { items: [], missing: [], diagnostics: [] }
			return {
				ok: true,
				text: "Memory listing.",
				data: {
					items: observed(settings, ctx, documents.items),
					total: result.total,
					offset,
					limit,
					next_offset: result.next_offset ?? null,
					exhaustive: result.exhaustive && !documents.missing?.length && !documents.diagnostics?.length,
					...(result.diagnostics?.length || documents.diagnostics?.length
						? { diagnostics: [...(result.diagnostics ?? []), ...(documents.diagnostics ?? [])] }
						: {}),
					...(documents.missing?.length ? { missing: documents.missing } : {}),
				},
			}
		},
	),
	tool("memory_update", { id: string, content: string, title: string, metadata }, ["id"], (args, ctx) =>
		changeMemory(args, ctx, false),
	),
	tool("memory_delete", { id: string }, ["id"], (args, ctx) => changeMemory(args, ctx, true)),
]

async function changeMemory(args: Record<string, unknown>, ctx: ToolContext | undefined, remove: boolean) {
	const settings = await loadSettings(),
		store = new MarkdownMemoryStore(settings),
		engine = store.engine
	if (!remove && !["content", "title", "metadata"].some((key) => Object.hasOwn(args, key)))
		throw new Error("Supply content, title or metadata to update a memory")
	const id = requiredStringArg(args.id, "id")
	const document = await engine.run("get", { id }, { signal: ctx?.signal })
	const expected = ctx?.sessionId
		? (memoryRevisions(ctx.sessionId, engine.root)[`${engine.root}:${id}`] ??
			memoryRevisions(ctx.sessionId, engine.root)[`${engine.root}:${document.record.id}`])
		: undefined
	const changes = Object.fromEntries(Object.entries(args).filter(([key]) => key !== "id"))
	try {
		if (expected && expected !== document.hash) throw new MemoryEngineError("Memory changed", "conflict")
		if (remove) await engine.run("delete", { id, expected_hash: document.hash }, { signal: ctx?.signal })
		else
			await store.update(id, {
				expectedHash: document.hash,
				...(args.content === undefined ? {} : { content: requiredStringArg(args.content, "content") }),
				...(args.title === undefined ? {} : { title: stringArg(args.title, "title") }),
				...(args.metadata === undefined
					? {}
					: { metadata: object(args.metadata, "metadata"), replaceMetadata: true }),
			})
	} catch (error) {
		if (!(error instanceof MemoryEngineError) || error.code !== "conflict") throw error
		const [current] = observed(settings, ctx, [await engine.run("get", { id }, { signal: ctx?.signal })])
		return {
			ok: false,
			text: "Memory changed. Reconcile this current record with your attempted change and submit again.",
			data: { conflict: true, current, attempted: { id, ...changes } },
		}
	}
	if (remove) return { ok: true, text: "Memory deleted.", data: { id } }
	const [saved] = observed(settings, ctx, [await engine.run("get", { id }, { signal: ctx?.signal })])
	return { ok: true, text: "Memory updated.", data: saved }
}
