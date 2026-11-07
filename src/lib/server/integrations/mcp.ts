import { mcpQueryAsync } from "./mcp-engine"
import { createHash } from "node:crypto"
import { firstNonEmpty } from "@clara/shared"
import { DEFAULT_BROWSER_SEARCH_BASE_URL } from "$lib/types/settings"
import type OpenAI from "openai"
import type { ToolCatalogItem } from "$lib/types/tools"
import { loadDeviceSettings } from "../core/settings"
import { currentUserId } from "../core/users"
import { llmString, maybeLlmString } from "../llm/strings"
import { normalizeToolArguments } from "../tools/argument-normalization"
import { randomUUID } from "node:crypto"
import { retainProducedAsset, saveAssetBuffer, sniffMime } from "../chat/assets"
import type { ToolResult } from "../tools/types"
import { isRecord } from "../records.ts"

interface NativeMcpResult {
	structuredContent?: unknown
	text: string
	isError: boolean
	images: string[]
	textParts?: string[]
	fallback?: string
}

interface McpCallResult {
	text: string
	isError: boolean
	attachments?: ToolResult["attachments"]
}

async function projectMcpResult(raw: NativeMcpResult, toolName: string): Promise<McpCallResult> {
	const attachments: NonNullable<ToolResult["attachments"]> = []
	for (const data of raw.images) {
		if (data.length > Math.ceil((32 * 1024 * 1024 * 4) / 3)) throw new Error("MCP image exceeds 32 MiB")
		const buffer = Buffer.from(data, "base64"),
			id = randomUUID()
		const asset = await retainProducedAsset(id, () => {
			const mimeType = sniffMime(buffer)
			if (!mimeType || !["image/png", "image/jpeg", "image/webp"].includes(mimeType))
				throw new Error("Unsupported MCP image format")
			const extension = mimeType === "image/jpeg" ? "jpg" : mimeType.split("/")[1]
			return saveAssetBuffer(buffer, {
				id,
				filename: `${toolName}-${attachments.length + 1}.${extension}`,
				mimeType,
				source: "tool",
				provenance: { tool: toolName },
				recover: true,
			})
		})
		attachments.push({ assetId: asset.id, alt: `Image from ${toolName}` })
	}
	return { text: raw.text, isError: raw.isError, ...(attachments.length ? { attachments } : {}) }
}

function mcpToolResult(result: McpCallResult): string | ToolResult {
	return result.attachments?.length
		? { ok: true, text: result.text || "Image observation captured.", attachments: result.attachments }
		: result.text
}

const MCP_TOOL_TIMEOUT_MS = 60_000
const MAX_MODEL_TOOL_NAME_LENGTH = 64

export interface MCPClientHandle {
	name: string
	title?: string
	description?: string
	instructions?: string
	transport?: "stdio" | "http" | "http-adapter"
	id?: string
	generation?: string
	tools: { name: string; description?: string; inputSchema: unknown }[]
}

export interface ResolvedMcpTool {
	handle: MCPClientHandle
	rawToolName: string
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	catalog: ToolCatalogItem
}

export function toOpenAITools(handles: MCPClientHandle[]): OpenAI.Chat.ChatCompletionTool[] {
	return getResolvedMcpTools(handles).map((tool) => tool.definition)
}

export function getMcpToolCatalog(handles: MCPClientHandle[]): ToolCatalogItem[] {
	return getResolvedMcpTools(handles).map((tool) => tool.catalog)
}

export function getResolvedMcpTools(handles: MCPClientHandle[]): ResolvedMcpTool[] {
	return mcpToolEntries(handles).map(({ handle, tool, name }) => {
		const override = maybeLlmString(`mcp_tools.${handle.name}.${tool.name}.description`, {
			server_name: handle.name,
			tool_name: tool.name,
		})
		const external = compactMcpDescription(tool.description)
		const catalog: ToolCatalogItem = {
			name,
			description: override ?? (external || mcpToolDescription(handle.name, tool.name)),
			descriptionSource: override ? "clara" : external ? "mcp" : "fallback",
			category: "MCP",
			source: "mcp",
			serverName: handle.name,
		}
		return {
			handle,
			rawToolName: tool.name,
			name,
			definition: {
				type: "function" as const,
				function: {
					name,
					description:
						override ?? firstNonEmpty(tool.description) ?? mcpToolDescription(handle.name, tool.name),
					parameters: centralizeMcpInputSchema(handle.name, tool.name, tool.inputSchema),
				},
			},
			catalog,
		}
	})
}

function compactMcpDescription(value: string | undefined): string {
	return (value ?? "").replace(/\s+/g, " ").trim().slice(0, 500)
}

export function canonicalMcpToolName(serverName: string, toolName: string, forceHash = false): string {
	const raw = `mcp__${serverName}__${toolName}`
	const normalized = raw.replace(/[^a-zA-Z0-9_-]/g, "_")
	const ambiguousSeparator = serverName.includes("__") || toolName.includes("__")
	if (!forceHash && !ambiguousSeparator && normalized === raw && normalized.length <= MAX_MODEL_TOOL_NAME_LENGTH) {
		return normalized
	}

	const hash = createHash("sha256").update(`${serverName}\0${toolName}`).digest("hex").slice(0, 8)
	const suffix = `__${hash}`
	return `${normalized.slice(0, MAX_MODEL_TOOL_NAME_LENGTH - suffix.length)}${suffix}`
}

function mcpToolEntries(handles: MCPClientHandle[]): {
	handle: MCPClientHandle
	tool: MCPClientHandle["tools"][number]
	name: string
}[] {
	const entries = handles.flatMap((handle) =>
		handle.tools.map((tool) => ({ handle, tool, name: canonicalMcpToolName(handle.name, tool.name) })),
	)
	const counts = new Map<string, number>()
	for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1)
	return entries.map((entry) =>
		counts.get(entry.name)! > 1
			? { ...entry, name: canonicalMcpToolName(entry.handle.name, entry.tool.name, true) }
			: entry,
	)
}

function mcpToolDescription(serverName: string, toolName: string): string {
	return (
		maybeLlmString(`mcp_tools.${serverName}.${toolName}.description`, {
			server_name: serverName,
			tool_name: toolName,
		}) ??
		llmString("mcp_tools.default.description", {
			server_name: serverName,
			tool_name: toolName,
		})
	)
}

function centralizeMcpInputSchema(serverName: string, toolName: string, inputSchema: unknown): Record<string, unknown> {
	const schema = cloneRecord(inputSchema) ?? { type: "object", properties: {} }
	centralizeSchemaDescriptions(schema, {
		serverName,
		toolName,
		path: [],
	})
	return schema
}

function centralizeSchemaDescriptions(
	schema: unknown,
	context: { serverName: string; toolName: string; path: string[] },
): void {
	if (!isRecord(schema)) return
	if (typeof schema.description === "string") {
		const override = maybeLlmString(mcpSchemaDescriptionKey(context), {
			server_name: context.serverName,
			tool_name: context.toolName,
			parameter: context.path.join("."),
		})
		if (override) schema.description = override
	}

	const properties = schema.properties
	if (isRecord(properties)) {
		for (const [name, propertySchema] of Object.entries(properties)) {
			centralizeSchemaDescriptions(propertySchema, {
				...context,
				path: [...context.path, name],
			})
		}
	}

	const items = schema.items
	if (Array.isArray(items)) {
		items.forEach((item, index) =>
			centralizeSchemaDescriptions(item, {
				...context,
				path: [...context.path, String(index)],
			}),
		)
	} else if (isRecord(items)) {
		centralizeSchemaDescriptions(items, {
			...context,
			path: [...context.path, "items"],
		})
	}

	for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
		const variants = schema[keyword]
		if (!Array.isArray(variants)) continue
		variants.forEach((variant, index) =>
			centralizeSchemaDescriptions(variant, {
				...context,
				path: [...context.path, keyword, String(index)],
			}),
		)
	}
}

function mcpSchemaDescriptionKey(context: { serverName: string; toolName: string; path: string[] }): string {
	const target = context.path.length ? `parameters.${context.path.join(".")}` : "input_schema"
	return `mcp_tools.${context.serverName}.${context.toolName}.${target}.description`
}

function cloneRecord(value: unknown): Record<string, unknown> | null {
	if (!isRecord(value)) return null
	return structuredClone(value)
}

export async function callMCPTool(
	handles: MCPClientHandle[],
	toolName: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	invocationId?: string,
): Promise<string | ToolResult> {
	const entry = mcpToolEntries(handles).find((candidate) => candidate.name === toolName)
	if (entry) return callMCPToolByRawName(entry.handle, entry.tool.name, args, toolName, signal, invocationId)
	return llmString("tool_results.mcp.not_found", { tool_name: toolName })
}

export async function callMCPToolByRawName(
	handle: MCPClientHandle,
	rawToolName: string,
	args: Record<string, unknown>,
	modelToolName = canonicalMcpToolName(handle.name, rawToolName),
	signal?: AbortSignal,
	invocationId?: string,
): Promise<string | ToolResult> {
	const tool = handle.tools.find((candidate) => candidate.name === rawToolName)
	if (tool && handle.generation) {
		const raw = await callMCPResult(handle, rawToolName, args, signal, modelToolName, invocationId)
		const result = await projectMcpResult(raw, modelToolName)
		if (result.isError) {
			const err = new Error(
				result.text || llmString("tool_results.mcp.returned_error", { tool_name: modelToolName }),
			)
			throw err
		}
		return mcpToolResult(result)
	}
	return llmString("tool_results.mcp.not_found", { tool_name: modelToolName })
}

/** Internal consumers may inspect individual text blocks without publishing media. */
export async function callMCPResult(
	handle: MCPClientHandle,
	rawToolName: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	modelToolName = canonicalMcpToolName(handle.name, rawToolName),
	invocationId?: string,
): Promise<NativeMcpResult> {
	signal?.throwIfAborted()
	const tool = handle.tools.find((candidate) => candidate.name === rawToolName)
	if (!tool || !handle.generation)
		throw new Error(llmString("tool_results.mcp.not_found", { tool_name: modelToolName }))
	args = normalizeToolArguments(args, tool.inputSchema)
	if (
		handle.name === "songya" &&
		isRecord(tool.inputSchema) &&
		isRecord(tool.inputSchema.properties) &&
		"type_user" in tool.inputSchema.properties
	)
		args = { ...args, type_user: currentUserId() }

	if (
		handle.name === "songya" &&
		args.user === undefined &&
		!((rawToolName === "save_memory" || rawToolName === "save_story") && args.id) &&
		isRecord(tool.inputSchema) &&
		isRecord(tool.inputSchema.properties) &&
		"user" in tool.inputSchema.properties
	) {
		args = { ...args, user: currentUserId() }
	}
	try {
		let raw: NativeMcpResult = await mcpQueryAsync(
			"call",
			{
				generation: handle.generation,
				name: rawToolName,
				args,
				...(invocationId ? { callKey: invocationId } : {}),
			},
			signal,
		)
		if (raw.fallback !== undefined)
			raw = await mcpQueryAsync(
				"search",
				{
					args,
					cause: raw.fallback,
					baseURL:
						firstNonEmpty(loadDeviceSettings().browserSearchBaseUrl) ?? DEFAULT_BROWSER_SEARCH_BASE_URL,
				},
				signal,
			)
		return raw
	} catch (error) {
		if (error instanceof Error && (error as Error & { timeout?: boolean }).timeout)
			throw Object.assign(
				new Error(
					llmString("tool_results.mcp.timeout", {
						tool_name: modelToolName,
						seconds: MCP_TOOL_TIMEOUT_MS / 1000,
					}),
				),
				{ outcomeUnknown: (error as Error & { outcomeUnknown?: boolean }).outcomeUnknown },
			)
		throw error
	}
}
