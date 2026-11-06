import { mcpQueryAsync } from "./mcp-engine"
import { firstNonEmpty } from "@clara/shared"
import { DEFAULT_BROWSER_SEARCH_BASE_URL } from "$lib/types/settings"
import type OpenAI from "openai"
import type { ToolCatalogItem } from "$lib/types/tools"
import { loadDeviceSettings } from "../core/settings"
import { currentUserId } from "../core/users"
import { llmString } from "../llm/strings"
import { normalizeToolArguments } from "../tools/argument-normalization"
import { randomUUID } from "node:crypto"
import { retainProducedAsset, saveAssetBuffer, sniffMime } from "../chat/assets"
import type { ToolResult } from "../tools/types"
import { isRecord } from "../records.ts"
import { toolRegistry } from "../tools/native-registry.ts"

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
	const bindings = toolRegistry<(Omit<ResolvedMcpTool, "handle"> & { handleIndex: number })[]>("mcp-bindings", {
		handles,
	})
	return bindings.map(({ handleIndex, ...binding }) => ({ ...binding, handle: handles[handleIndex] }))
}

export function canonicalMcpToolName(serverName: string, toolName: string, forceHash = false): string {
	return toolRegistry<string>("mcp-name", { serverName, toolName, forceHash })
}

export async function callMCPTool(
	handles: MCPClientHandle[],
	toolName: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
	invocationId?: string,
): Promise<string | ToolResult> {
	const entry = toolRegistry<{ handleIndex: number; rawToolName: string; name: string }[]>("mcp-bindings", {
		handles,
		namesOnly: true,
	}).find((candidate) => candidate.name === toolName)
	if (entry)
		return callMCPToolByRawName(handles[entry.handleIndex], entry.rawToolName, args, toolName, signal, invocationId)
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
