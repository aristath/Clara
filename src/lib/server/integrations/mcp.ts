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
	transport?: "stdio" | "http"
	client?: Client
	url?: string
	markUnhealthy?: (reason: unknown) => void
	tools: { name: string; inputSchema: unknown }[]
}

export async function connectMCPServer(config: MCPServerConfig): Promise<MCPClientHandle> {
	if (config.transport === "http") return connectHttpMCPServer(config)
	if (!config.command) throw new Error(`MCP server "${config.name}" has no command`)

	const transport = new StdioClientTransport({
		command: config.command,
		args: config.args ?? [],
		env: config.env ? ({ ...process.env, ...config.env } as Record<string, string>) : undefined,
	})

	const client = new Client({ name: "clara", version: "0.1.0" })
	await client.connect(transport)

	const { tools } = await client.listTools()

	return {
		name: config.name,
		transport: "stdio",
		client,
		tools: tools.map((t) => ({
			name: t.name,
			inputSchema: t.inputSchema,
		})),
	}
}

async function connectHttpMCPServer(config: MCPServerConfig): Promise<MCPClientHandle> {
	if (!config.url) throw new Error(`HTTP MCP server "${config.name}" has no URL`)
	const response = await fetch(new URL("/tools", normalizedHttpMcpUrl(config.url)), {
		signal: AbortSignal.timeout(MCP_TOOL_TIMEOUT_MS),
	})
	if (!response.ok) throw new Error(`HTTP MCP server "${config.name}" returned ${response.status} from /tools`)
	const payload = (await response.json()) as unknown
	const tools =
		isRecord(payload) && Array.isArray(payload.tools)
			? payload.tools
					.filter(isRecord)
					.map((tool) => ({
						name: typeof tool.name === "string" ? tool.name : "",
						inputSchema: tool.inputSchema ?? {},
					}))
					.filter((tool) => tool.name)
			: []
	return {
		name: config.name,
		transport: "http",
		url: normalizedHttpMcpUrl(config.url),
		tools,
	}
}

export async function connectAllMCPServers(configs: MCPServerConfig[]): Promise<MCPClientHandle[]> {
	const results = await Promise.allSettled(configs.map(connectMCPServer))
	return results
		.filter((r): r is PromiseFulfilledResult<MCPClientHandle> => r.status === "fulfilled")
		.map((r) => r.value)
}

export async function disconnectAllMCPServers(handles: MCPClientHandle[]): Promise<void> {
	await Promise.allSettled(handles.map((h) => (h.client ? h.client.close() : Promise.resolve())))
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function callMCPTool(
	handles: MCPClientHandle[],
	toolName: string,
	args: Record<string, unknown>,
): Promise<string> {
	for (const handle of handles) {
		const tool = handle.tools.find((t) => t.name === toolName)
		if (!tool) continue
		if (handle.transport === "http") {
			const result = await callMcpWithFallback(handle, toolName, args, () =>
				callHttpMCPTool(handle, toolName, args),
			)
			if (result.isError) {
				const err = new Error(
					result.text || llmString("tool_results.mcp.returned_error", { tool_name: toolName }),
				)
				if (toolName === SEARXNG_SEARCH_TOOL) return callSearchFallback(args, err)
				throw err
			}
			if (toolName === SEARXNG_SEARCH_TOOL && looksLikeSearchFailure(result.text)) {
				return callSearchFallback(args, new Error(result.text))
			}
			return result.text
		}
		if (!handle.client) continue
		const result = await callMcpWithFallback(handle, toolName, args, async () => {
			const raw = await withTimeout(
				handle.client!.callTool({ name: toolName, arguments: args }),
				MCP_TOOL_TIMEOUT_MS,
				llmString("tool_results.mcp.timeout", {
					tool_name: toolName,
					seconds: MCP_TOOL_TIMEOUT_MS / 1000,
				}),
			)
			return {
				text: contentText(raw),
				isError: isRecord(raw) && raw.isError === true,
			}
		})
		if (result.isError) {
			const err = new Error(result.text || llmString("tool_results.mcp.returned_error", { tool_name: toolName }))
			if (toolName === SEARXNG_SEARCH_TOOL) return callSearchFallback(args, err)
			throw err
		}
		if (toolName === SEARXNG_SEARCH_TOOL && looksLikeSearchFailure(result.text)) {
			return callSearchFallback(args, new Error(result.text))
		}
		return result.text
	}
	return llmString("tool_results.mcp.not_found", { tool_name: toolName })
}

async function callMcpWithFallback(
	handle: MCPClientHandle,
	toolName: string,
	args: Record<string, unknown>,
	call: () => Promise<{ text: string; isError: boolean }>,
): Promise<{ text: string; isError: boolean }> {
	try {
		return await call()
	} catch (err: unknown) {
		handle.markUnhealthy?.(err)
		if (toolName === SEARXNG_SEARCH_TOOL) {
			return {
				text: await callSearchFallback(args, asError(err)),
				isError: false,
			}
		}
		throw err
	}
}

async function callHttpMCPTool(
	handle: MCPClientHandle,
	toolName: string,
	args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
	if (!handle.url) throw new Error(`HTTP MCP server "${handle.name}" has no URL`)
	const response = await fetch(new URL("/call", handle.url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ name: toolName, arguments: args }),
		signal: AbortSignal.timeout(MCP_TOOL_TIMEOUT_MS),
	})
	const text = await response.text()
	if (!response.ok) return { text, isError: true }
	let payload: unknown
	try {
		payload = JSON.parse(text)
	} catch {
		return { text, isError: false }
	}
	return {
		text: contentText(payload),
		isError: isRecord(payload) && payload.isError === true,
	}
}

async function callSearchFallback(args: Record<string, unknown>, originalError: Error): Promise<string> {
	let baseUrl: string | null
	try {
		baseUrl = await searchFallbackBaseUrl()
	} catch (err: unknown) {
		throw new Error(
			`SearXNG failed (${originalError.message}); browser-search config failed (${messageFromError(err)})`,
			{ cause: err },
		)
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
		throw new Error(
			`SearXNG failed (${originalError.message}); browser-search fallback failed (${text || response.statusText})`,
		)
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
	return /\b429\b|rate\s*limit|too many requests|blocked|captcha|forbidden|timed out|unavailable|no results found/i.test(
		text,
	)
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT"
}

function messageFromError(err: unknown): string {
	if (err instanceof Error) return err.message
	if (typeof err === "string") return err
	return String(err)
}

function asError(err: unknown): Error {
	if (err instanceof Error) return err
	return new Error(messageFromError(err))
}

function contentText(result: unknown): string {
	if (!isRecord(result)) return ""
	const content = Array.isArray(result.content) ? (result.content as { type: string; text?: string }[]) : []
	return content
		.filter((c) => c.type === "text" && c.text)
		.map((c) => c.text!)
		.join("\n")
}

function normalizedHttpMcpUrl(raw: string): string {
	const parsed = new URL(raw)
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("HTTP MCP URL must use http(s)")
	}
	return parsed.toString().replace(/\/$/, "")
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
