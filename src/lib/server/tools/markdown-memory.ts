import { loadSettings } from "../core/settings"
import { requireMarkdownMemory, markdownMemoryEngine } from "../memory/markdown-config"
import type { EngineQuery } from "../memory/markdown-engine"
import { standaloneMemory, originalAccounts } from "../memory/user-history"
import { createMemoryRecord, patchMemoryRecord, memoryTypes, memoryText, type MemoryEvidence } from "../memory/records"
import { optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"
import { llmString } from "../llm/strings"
import { captureSources, captureAnchor } from "../memory/capture-sources"
import { createHash } from "node:crypto"

const sourceMessages = {
	type: "array",
	description: "",
	items: {
		type: "object",
		additionalProperties: false,
		properties: { session_id: { type: "string" }, message_id: { type: "integer", minimum: 1 } },
		required: ["session_id", "message_id"],
	},
}
const value = {
	type: "object",
	description:
		"Typed value: {type:'text',text:'Dimitra'}, {type:'number',number:3}, {type:'boolean',boolean:true}, {type:'reference',ref:'record-id'}, {type:'time',time:{date:'2008',approximate:true}} or {type:'list',items:[typed values]}. Time also accepts start/end (open bounds allowed), unknown and description. Dates retain YYYY/YYYY-MM/YYYY-MM-DD precision.",
}
const filter = {
	type: "object",
	properties: {
		taxonomy: { type: "string" },
		op: {
			type: "string",
			enum: [
				"eq",
				"ne",
				"exists",
				"not_exists",
				"contains",
				"gt",
				"gte",
				"lt",
				"lte",
				"overlaps",
				"before",
				"after",
			],
		},
		value,
	},
	required: ["taxonomy", "op"],
	additionalProperties: false,
}

async function selectedEngine(args: Record<string, unknown>) {
	const settings = await loadSettings()
	requireMarkdownMemory(settings)
	if (Object.hasOwn(args, "collection"))
		throw new Error("Use memory_query filters to select memories; do not supply collection")
	return { engine: markdownMemoryEngine(settings) }
}
function object(value: unknown, name: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`)
	return value as Record<string, unknown>
}

export const markdownMemoryTools: BuiltinTool[] = [
	{
		name: "memory_record",
		definition: {
			type: "function",
			function: {
				name: "memory_record",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						operation_id: { type: "string", description: "" },
						source_messages: structuredClone(sourceMessages),
						context_messages: structuredClone(sourceMessages),
						original_account: { type: ["string", "null"], description: "" },
						action: { type: "string", enum: ["read", "create", "patch", "delete"], description: "" },
						ids: { type: "array", items: { type: "string" }, description: "" },
						expected_hash: { type: "string", description: "" },
						record: {
							type: "object",
							description: "",
							properties: {
								id: { type: "string" },
								title: { type: "string" },
								kind: { type: ["string", "null"] },
								body: { type: "string" },
								taxonomies: {
									type: ["object", "null"],
									additionalProperties: { type: ["array", "null"], items: value },
								},
								links: {
									type: ["array", "null"],
									items: {
										type: "object",
										properties: { relation: { type: "string" }, target: { type: "string" } },
										required: ["relation", "target"],
										additionalProperties: false,
									},
								},
								sources: { type: ["array", "null"], items: { type: "object" } },
								extra: { type: ["object", "null"] },
							},
							additionalProperties: false,
						},
					},
					required: ["action"],
				},
			},
		},
		execute: async (args, ctx) => {
			const { engine } = await selectedEngine(args)
			const options = { signal: ctx?.signal }
			const action = requiredStringArg(args.action, "action")
			if (action === "read") {
				if (!Array.isArray(args.ids) || !args.ids.length || !args.ids.every((id) => typeof id === "string"))
					throw new Error("ids must be a nonempty array of record IDs")
				const result = await engine.run("get-many", { ids: args.ids }, options)
				return {
					ok: true,
					text: "Memory records read.",
					data: {
						...result,
						items: result.items.map(({ requested_id: _requested, ...document }) => ({
							...document,
							record: { ...document.record, body: memoryText(document.record) },
							original_accounts: originalAccounts(document.record.body ?? "", document.record.sources),
						})),
					},
				}
			}
			if (action === "create") {
				const { operation_id, source_messages, context_messages, original_account } = args
				const sources = source_messages ?? (original_account === undefined ? captureSources(ctx) : undefined)
				const captureId =
					ctx?.sessionId && ctx.invocationId
						? `capture:${createHash("sha256")
								.update(
									JSON.stringify([
										ctx.sessionId,
										captureAnchor(ctx),
										sources,
										context_messages,
										original_account,
										args.record,
									]),
								)
								.digest("hex")}`
						: ctx?.invocationId
				const receipt = await createMemoryRecord(
					engine,
					object(args.record, "record"),
					{
						operation_id: operation_id ?? (object(args.record, "record").id ? undefined : captureId),
						...(Array.isArray(sources) && sources.length ? { source_messages: sources } : {}),
						context_messages,
						original_account,
					} as MemoryEvidence,
					{
						...options,
						...(ctx?.sessionId && ctx.messageId && ctx.invocationId
							? {
									origin: {
										session_id: ctx.sessionId,
										message_id: ctx.messageId,
										invocation_id: ctx.invocationId,
									},
								}
							: {}),
					},
				)
				return { ok: true, text: "Memory saved.", data: receipt }
			}
			if (!Array.isArray(args.ids) || args.ids.length !== 1 || typeof args.ids[0] !== "string")
				throw new Error("patch/delete requires exactly one ID in ids")
			const id = args.ids[0],
				expected_hash = requiredStringArg(args.expected_hash, "expected_hash")
			const { source_messages, context_messages, original_account } = args
			const evidence =
				source_messages !== undefined || context_messages !== undefined || original_account !== undefined
					? ({ source_messages, context_messages, original_account } as MemoryEvidence)
					: undefined
			const receipt =
				action === "patch"
					? await patchMemoryRecord(engine, id, expected_hash, object(args.record, "record"), {
							...options,
							evidence,
						})
					: action === "delete"
						? await engine.run("delete", { id, expected_hash }, options)
						: undefined
			if (!receipt) throw new Error("Unknown memory_record action")
			return {
				ok: true,
				text: `Memory ${action === "patch" ? "updated" : "deleted"}.`,
				data: { ...receipt },
			}
		},
	},
	{
		name: "memory_query",
		definition: {
			type: "function",
			function: {
				name: "memory_query",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						mode: {
							type: "string",
							enum: ["structured", "lexical", "semantic", "hybrid"],
							description: "",
						},
						query: {
							type: ["object", "string"],
							description: "",
							additionalProperties: false,
							properties: {
								all: { type: "array", items: filter },
								any: { type: "array", items: filter },
								ids: { type: "array", items: { type: "string" } },
								kind: { type: "string" },
								text: { type: "string" },
								include_uncertain: { type: "boolean" },
								sort: {
									type: "array",
									items: {
										type: "object",
										properties: { field: { type: "string" }, desc: { type: "boolean" } },
										required: ["field"],
										additionalProperties: false,
									},
								},
								limit: { type: "integer", minimum: 1, maximum: 50, default: 50 },
								offset: { type: "integer", minimum: 0, default: 0 },
							},
						},
					},
					required: ["query"],
				},
			},
		},
		execute: async (args, ctx) => {
			const { engine } = await selectedEngine(args)
			const input = (
				typeof args.query === "string"
					? { text: requiredStringArg(args.query, "query") }
					: object(args.query, "query")
			) as EngineQuery
			const pageSize = optionalFiniteNumberArg(input.limit, "query.limit") ?? 50
			const start = optionalFiniteNumberArg(input.offset, "query.offset") ?? 0
			if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50)
				throw new Error(llmString("tool_errors.memory.page_size"))
			if (!Number.isSafeInteger(start) || start < 0) throw new Error(llmString("tool_errors.memory.offset"))
			const query = { ...input, limit: pageSize, offset: start }
			const mode = args.mode ?? (typeof args.query === "string" ? "hybrid" : "structured")
			if (typeof mode !== "string" || !["structured", "lexical", "semantic", "hybrid"].includes(mode))
				throw new Error("Invalid memory query mode")
			const { text, limit, offset, ...filter } = query
			const results =
				mode === "structured"
					? await engine.run("query", query, { signal: ctx?.signal })
					: await engine.run(
							"search",
							{
								text: requiredStringArg(text, "query.text"),
								mode: mode as "lexical" | "semantic" | "hybrid",
								filter,
								limit,
								offset,
							},
							{ signal: ctx?.signal },
						)
			// Keep native ranking/filtering, but expose the complete standalone section
			// rather than a query-dependent snippet from the original testimony.
			if (results.items.length) {
				const documents = await engine.run(
					"get-many",
					{ ids: results.items.map((hit) => hit.id) },
					{ signal: ctx?.signal },
				)
				const byId = new Map(documents.items.map((document) => [document.record.id, document]))
				for (const hit of results.items) {
					const document = byId.get(hit.id)
					if (document?.hash !== hit.hash) continue
					Object.assign(hit, { memory_types: memoryTypes(document.record) })
					const memory = standaloneMemory(document.record.body ?? "")
					if (document?.hash !== hit.hash || !memory) continue
					hit.excerpt = memory.text
					hit.body_start_line = memory.startLine
					hit.body_end_line = memory.endLine
				}
			}
			const { items, total, next_offset, ...details } = results
			return {
				ok: true,
				text: llmString("tool_results.memory.query_page", {
					count: items.length,
					total,
					offset: start,
					limit: pageSize,
					pagination:
						next_offset == null
							? llmString("tool_results.memory.last_page")
							: llmString("tool_results.memory.next_page", { next_offset }),
				}),
				data: {
					total,
					returned: items.length,
					offset: start,
					limit: pageSize,
					next_offset: next_offset ?? null,
					...details,
					items,
				},
			}
		},
	},
	{
		name: "memory_vocabulary",
		definition: {
			type: "function",
			function: {
				name: "memory_vocabulary",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						name: { type: "string", description: "" },
						search: { type: "string", description: "" },
						limit: { type: "integer", minimum: 0, description: "" },
						offset: { type: "integer", minimum: 0, description: "" },
					},
				},
			},
		},
		execute: async (args, ctx) => {
			const { engine } = await selectedEngine(args)
			const result =
				args.name === undefined
					? await engine.run("taxonomies", undefined, { signal: ctx?.signal })
					: await engine.run(
							"entries",
							{
								name: requiredStringArg(args.name, "name"),
								search: args.search as string | undefined,
								limit: args.limit as number | undefined,
								offset: args.offset as number | undefined,
							},
							{ signal: ctx?.signal },
						)
			return {
				ok: true,
				text: args.name === undefined ? "Taxonomy names." : "Requested vocabulary entries.",
				data: { ...result },
			}
		},
	},
	{
		name: "memory_graph",
		definition: {
			type: "function",
			function: {
				name: "memory_graph",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", description: "" },
						direction: { type: "string", enum: ["both", "incoming", "outgoing"], description: "" },
						relation: { type: "string", description: "" },
						depth: { type: "integer", minimum: 0, description: "" },
						limit: { type: "integer", minimum: 0, description: "" },
						offset: { type: "integer", minimum: 0, description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: async (args, ctx) => {
			const { engine } = await selectedEngine(args)
			const input = args
			const result = await engine.run(
				"traverse",
				{ ...input, id: requiredStringArg(args.id, "id") },
				{ signal: ctx?.signal },
			)
			return { ok: true, text: `Found ${result.total} memory relationships.`, data: { ...result } }
		},
	},
]
