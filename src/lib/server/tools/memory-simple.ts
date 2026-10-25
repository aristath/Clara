import { createHash } from "node:crypto"
import { join } from "node:path"
import { loadSettings } from "../core/settings"
import { userDataDir } from "../core/users"
import { readChatRecord, writeChatRecord } from "../chat/file-records"
import { chatStore } from "../chat/file-store"
import { getChatRun } from "../chat/run-state"
import { toolResultStatus, contentText, type MessagePart } from "@clara/shared"
import { isContinuation } from "../chat/continuation"
import { requireMarkdownMemory, markdownMemoryEngine } from "../memory/markdown-config"
import { memoryText, patchMemoryRecord } from "../memory/records"
import { originalAccounts } from "../memory/user-history"
import { captureSources } from "../memory/capture-sources"
import { requiredStringArg, type BuiltinTool, type ToolContext } from "./types"

function revisionsPath(ctx?: ToolContext) {
	if (!ctx?.sessionId) throw new Error("Memory editing requires an active conversation")
	return join(
		userDataDir(),
		"working-memory",
		`${createHash("sha256").update(ctx.sessionId).digest("hex")}.memories.json`,
	)
}
function rememberRevisions(ctx: ToolContext | undefined, items: { id: string; hash: string }[]) {
	if (!ctx?.sessionId) return
	const path = revisionsPath(ctx)
	const revisions = readChatRecord<Record<string, string>>(path) ?? {}
	for (const item of items) revisions[item.id] = item.hash
	writeChatRecord(path, revisions)
}
function revision(ctx: ToolContext | undefined, id: string) {
	const hash = readChatRecord<Record<string, string>>(revisionsPath(ctx))?.[id]
	if (!hash) throw new Error("Read or find this memory before changing it")
	return hash
}

/** A read-back can use a confirmed save the harness already knows, never a claimed or guessed ID. */
function savedMemoryId(ctx?: ToolContext): string {
	if (!ctx?.sessionId || !ctx.messageId) throw new Error("Supply the memory ID returned by a save or search")
	const run = getChatRun(null, ctx.sessionId)
	let parts: MessagePart[]
	if (run?.assistantMessageId === ctx.messageId) {
		// Tool continuations split display rows; the run's event ledger keeps the actual reply.
		const steer = run.streamEvents.findLastIndex((event) => event.type === "steer" && event.deliveredIds.length > 0)
		parts = [...run.streamEvents.slice(steer + 1), ...run.pendingMessageEvents].flatMap((event) =>
			event.type === "tool_call" || event.type === "tool_result" ? [event] : [],
		)
	} else {
		const rows = chatStore()
			.messages(ctx.sessionId, { includeStreaming: true })
			.filter((message) => message.id <= ctx.messageId!)
		const request = rows.findLastIndex(
			(message) => message.role === "user" && !isContinuation(contentText(message.content)),
		)
		parts = rows.slice(request + 1).flatMap((message) => message.content.parts)
	}
	const creations = new Set(
		parts.flatMap((part) => {
			if (part.type !== "tool_call" || part.name !== "memory_record") return []
			try {
				const args: unknown = typeof part.args === "string" ? JSON.parse(part.args) : part.args
				return args && typeof args === "object" && "action" in args && args.action === "create" ? [part.id] : []
			} catch {
				return []
			}
		}),
	)
	const ids = new Set(
		parts.flatMap((part) => {
			if (
				part.type !== "tool_result" ||
				!creations.has(part.shortcode?.callId ?? part.id) ||
				toolResultStatus(part) !== "completed"
			)
				return []
			try {
				const data: unknown = JSON.parse(part.result.split("\n[data]\n")[1])
				return data && typeof data === "object" && "id" in data && typeof data.id === "string" ? [data.id] : []
			} catch {
				return []
			}
		}),
	)
	if (ids.size !== 1) throw new Error("Supply a memory ID: this response has no single confirmed save to read back")
	return [...ids][0]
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
					additionalProperties: false,
					properties,
					required,
				},
			},
		},
		execute: (args, ctx) => {
			if (Object.keys(args).some((key) => !Object.hasOwn(properties, key)))
				throw new Error(`Use ${name} with ${Object.keys(properties).join(" and ")}`)
			return execute(args, ctx)
		},
	}
}
const id = { type: "string", description: "" }

export const simpleMemoryTools: BuiltinTool[] = [
	tool("memory_search", { text: { type: "string", description: "" } }, ["text"], async (args, ctx) => {
		const settings = await loadSettings()
		requireMarkdownMemory(settings)
		const engine = markdownMemoryEngine(settings)
		const result = await engine.run(
			"search",
			{ text: requiredStringArg(args.text, "text"), mode: "hybrid", limit: 10 },
			{ signal: ctx?.signal },
		)
		const documents = result.items.length
			? await engine.run("get-many", { ids: result.items.map((item) => item.id) }, { signal: ctx?.signal })
			: { items: [] }
		const byId = new Map(documents.items.map((document) => [document.requested_id ?? document.record.id, document]))
		rememberRevisions(
			ctx,
			documents.items.map((document) => ({ id: document.record.id, hash: document.hash })),
		)
		const seen = new Set<string>()
		const memories = result.items.flatMap((item) => {
			const document = byId.get(item.id)
			if (!document || seen.has(document.record.id)) return []
			seen.add(document.record.id)
			return [{ id: document.record.id, text: memoryText(document.record) }]
		})
		return {
			ok: true,
			text: result.items.length
				? "Matching memories. Search is selective, not proof of completeness."
				: "No matching memories found by this search.",
			data: {
				memories,
				...(result.degraded?.length ? { degraded: result.degraded } : {}),
			},
		}
	}),
	tool("memory_read", { id }, [], async (args, ctx) => {
		const settings = await loadSettings()
		requireMarkdownMemory(settings)
		const document = await markdownMemoryEngine(settings).run(
			"get",
			{ id: args.id === undefined ? savedMemoryId(ctx) : requiredStringArg(args.id, "id") },
			{ signal: ctx?.signal },
		)
		rememberRevisions(ctx, [{ id: document.record.id, hash: document.hash }])
		return {
			ok: true,
			text: memoryText(document.record),
			data: {
				id: document.record.id,
				original_accounts: originalAccounts(document.record.body ?? "", document.record.sources),
			},
		}
	}),
	tool("memory_update", { id, text: { type: "string", description: "" } }, ["id", "text"], async (args, ctx) => {
		const settings = await loadSettings()
		requireMarkdownMemory(settings)
		const memoryId = requiredStringArg(args.id, "id")
		const sources = captureSources(ctx)
		const receipt = await patchMemoryRecord(
			markdownMemoryEngine(settings),
			memoryId,
			revision(ctx, memoryId),
			{
				body: requiredStringArg(args.text, "text"),
			},
			{
				signal: ctx?.signal,
				...(sources.length ? { evidence: { source_messages: sources }, appendEvidence: true } : {}),
			},
		)
		if (receipt.hash) rememberRevisions(ctx, [{ id: receipt.id, hash: receipt.hash }])
		return { ok: true, text: "Memory updated. Read it back when checking its content.", data: { id: receipt.id } }
	}),
	tool("memory_delete", { id }, ["id"], async (args, ctx) => {
		const settings = await loadSettings()
		requireMarkdownMemory(settings)
		const memoryId = requiredStringArg(args.id, "id")
		await markdownMemoryEngine(settings).run(
			"delete",
			{ id: memoryId, expected_hash: revision(ctx, memoryId) },
			{ signal: ctx?.signal },
		)
		return { ok: true, text: "Memory deleted.", data: { id: memoryId } }
	}),
]
