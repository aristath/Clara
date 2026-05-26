import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { MCPServerConfig } from "$lib/types/settings"
import type OpenAI from "openai"
import { llmString, maybeLlmString } from "../llm/strings"

const MCP_TOOL_TIMEOUT_MS = 60_000
const SEARXNG_SEARCH_TOOL = "searxng_web_search"
const SEARCH_FALLBACK_TIMEOUT_MS = 60_000
const SEARCH_FALLBACK_CONFIG_PATH = join(process.cwd(), "apps/browser-search/config.json")

export interface MCPClientHandle {
	name: string
	client: Client
	tools: Array<{ name: string; inputSchema: unknown }>
}

export async function connectMCPServer(config: MCPServerConfig): Promise<MCPClientHandle> {
	const transport = new StdioClientTransport({
		command: config.command,
		args: config.args ?? [],
		env: config.env ? { ...process.env, ...config.env } as Record<string, string> : undefined,
	})

	const client = new Client({ name: "clara", version: "0.1.0" })
	await client.connect(transport)

	const { tools } = await client.listTools()

	return {
		name: config.name,
		client,
			tools: tools.map((t) => ({
				name: t.name,
				inputSchema: t.inputSchema,
			})),
	}
}

export async function connectAllMCPServers(configs: MCPServerConfig[]): Promise<MCPClientHandle[]> {
	const results = await Promise.allSettled(configs.map(connectMCPServer))
	return results
		.filter((r): r is PromiseFulfilledResult<MCPClientHandle> => r.status === "fulfilled")
		.map((r) => r.value)
}

export async function disconnectAllMCPServers(handles: MCPClientHandle[]): Promise<void> {
	await Promise.allSettled(handles.map((h) => h.client.close()))
}

export function toOpenAITools(handles: MCPClientHandle[]): OpenAI.Chat.ChatCompletionTool[] {
	// Dedupe by tool name across handles. If two servers expose the same tool,
	// the first-connected wins (matches callMCPTool's lookup order). Sending
	// duplicate function definitions to the LLM is at best wasteful and at worst
	// rejected by the API.
	const seen = new Map<string, { handle: string; tool: OpenAI.Chat.ChatCompletionTool }>()
	for (const h of handles) {
		for (const t of h.tools) {
			const existing = seen.get(t.name)
			if (existing) {
				console.warn(`MCP tool name collision: '${t.name}' from '${h.name}' shadowed by '${existing.handle}'`)
				continue
			}
			seen.set(t.name, {
				handle: h.name,
				tool: {
					type: "function" as const,
					function: {
						name: t.name,
						description: mcpToolDescription(h.name, t.name),
						parameters: centralizeMcpInputSchema(h.name, t.name, t.inputSchema),
					},
				},
			})
		}
	}
	return Array.from(seen.values()).map((v) => v.tool)
}

function mcpToolDescription(serverName: string, toolName: string): string {
	return maybeLlmString(`mcp_tools.${serverName}.${toolName}.description`, {
		server_name: serverName,
		tool_name: toolName,
	}) ?? llmString("mcp_tools.default.description", {
		server_name: serverName,
		tool_name: toolName,
	})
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

function centralizeSchemaDescriptions(schema: unknown, context: { serverName: string; toolName: string; path: string[] }): void {
	if (!isRecord(schema)) return
	if (typeof schema.description === "string") {
		const override = maybeLlmString(mcpSchemaDescriptionKey(context), {
			server_name: context.serverName,
			tool_name: context.toolName,
			parameter: context.path.join("."),
		})
		if (override) schema.description = override
		else delete schema.description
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
		items.forEach((item, index) => centralizeSchemaDescriptions(item, {
			...context,
			path: [...context.path, String(index)],
		}))
	} else if (isRecord(items)) {
		centralizeSchemaDescriptions(items, {
			...context,
			path: [...context.path, "items"],
		})
	}

	for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
		const variants = schema[keyword]
		if (!Array.isArray(variants)) continue
		variants.forEach((variant, index) => centralizeSchemaDescriptions(variant, {
			...context,
			path: [...context.path, keyword, String(index)],
		}))
	}
}

function mcpSchemaDescriptionKey(context: { serverName: string; toolName: string; path: string[] }): string {
	const target = context.path.length ? `parameters.${context.path.join(".")}` : "input_schema"
	return `mcp_tools.${context.serverName}.${context.toolName}.${target}.description`
}

function cloneRecord(value: unknown): Record<string, unknown> | null {
	if (!isRecord(value)) return null
	return structuredClone(value) as Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function callMCPTool(
	handles: MCPClientHandle[],
	toolName: string,
	args: Record<string, unknown>
): Promise<string> {
	for (const handle of handles) {
		const tool = handle.tools.find((t) => t.name === toolName)
		if (!tool) continue
		const result = await withTimeout(
			handle.client.callTool({ name: toolName, arguments: args }),
			MCP_TOOL_TIMEOUT_MS,
			llmString("tool_results.mcp.timeout", {
				tool_name: toolName,
				seconds: MCP_TOOL_TIMEOUT_MS / 1000,
			}),
		)
		const content = Array.isArray(result.content) ? result.content as Array<{ type: string; text?: string }> : []
		const text = content
			.filter((c) => c.type === "text" && c.text)
			.map((c) => c.text!)
			.join("\n")
		if (result.isError) {
			const err = new Error(text || llmString("tool_results.mcp.returned_error", { tool_name: toolName }))
			if (toolName === SEARXNG_SEARCH_TOOL) return callSearchFallback(args, err)
			throw err
		}
		if (toolName === SEARXNG_SEARCH_TOOL && looksLikeSearchFailure(text)) {
			return callSearchFallback(args, new Error(text))
		}
		return text
	}
	return llmString("tool_results.mcp.not_found", { tool_name: toolName })
}

async function callSearchFallback(args: Record<string, unknown>, originalError: Error): Promise<string> {
	let baseUrl: string | null
	try {
		baseUrl = await searchFallbackBaseUrl()
	} catch (err: unknown) {
		throw new Error(`SearXNG failed (${originalError.message}); browser-search config failed (${messageFromError(err)})`)
	}
	if (!baseUrl) throw originalError
	const query = searchQuery(args)
	const limit = searchLimit(args)
	const response = await fetch(new URL("/search", baseUrl), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ query, limit }),
		signal: AbortSignal.timeout(SEARCH_FALLBACK_TIMEOUT_MS),
	})
	const text = await response.text()
	if (!response.ok) {
		throw new Error(`SearXNG failed (${originalError.message}); browser-search fallback failed (${text || response.statusText})`)
	}
	if (!text.trim()) {
		throw new Error(`SearXNG failed (${originalError.message}); browser-search fallback returned no results`)
	}
	return text
}

async function searchFallbackBaseUrl(): Promise<string | null> {
	try {
		const raw = JSON.parse(await readFile(SEARCH_FALLBACK_CONFIG_PATH, "utf8")) as unknown
		if (!isRecord(raw)) return null
		const baseUrl = typeof raw.publicUrl === "string" ? raw.publicUrl.trim() : ""
		return baseUrl || null
	} catch (err: unknown) {
		if (isMissingPathError(err)) return null
		throw err
	}
}

function searchQuery(args: Record<string, unknown>): string {
	const value = args.query ?? args.q
	if (typeof value === "string" && value.trim()) return value.trim()
	throw new Error("searxng_web_search requires a query for browser-search fallback")
}

function searchLimit(args: Record<string, unknown>): number {
	const value = args.limit ?? args.count ?? args.num_results
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : 10
	return Math.max(1, Math.min(20, Number.isFinite(parsed) ? Math.floor(parsed) : 10))
}

function looksLikeSearchFailure(text: string): boolean {
	if (/\bURL:\s*https?:\/\//i.test(text)) return false
	if (text.length > 1000) return false
	return /\b429\b|rate\s*limit|too many requests|blocked|captcha|forbidden|timed out|unavailable/i.test(text)
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object"
		&& err !== null
		&& "code" in err
		&& (err as { code?: unknown }).code === "ENOENT"
}

function messageFromError(err: unknown): string {
	if (err instanceof Error) return err.message
	if (typeof err === "string") return err
	return String(err)
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined
	const timeoutPromise = new Promise<never>((_, reject) => {
		timeout = setTimeout(() => reject(new Error(message)), ms)
	})
	try {
		return await Promise.race([promise, timeoutPromise])
	} finally {
		if (timeout) clearTimeout(timeout)
	}
}
