import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { firstNonEmpty } from "@clara/shared"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { DEFAULT_BROWSER_SEARCH_BASE_URL, type MCPServerConfig } from "$lib/types/settings"
import type OpenAI from "openai"
import { loadDeviceSettings } from "../core/settings"
import { llmString, maybeLlmString } from "../llm/strings"

const MCP_TOOL_TIMEOUT_MS = 60_000
const SEARXNG_SEARCH_TOOL = "searxng_web_search"
const SEARCH_FALLBACK_TIMEOUT_MS = 60_000

export interface MCPClientHandle {
	name: string
	transport?: "stdio" | "http" | "http-adapter"
	client?: Client
	url?: string
	headers?: Record<string, string>
	markUnhealthy?: (reason: unknown) => void
	tools: { name: string; inputSchema: unknown }[]
}

async function connectMCPServer(config: MCPServerConfig): Promise<MCPClientHandle> {
	if (config.transport === "http") return connectStreamableHttpMCPServerWithAdapterFallback(config)
	if (config.transport === "http-adapter") return connectHttpAdapterMCPServer(config)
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

async function connectStreamableHttpMCPServerWithAdapterFallback(config: MCPServerConfig): Promise<MCPClientHandle> {
	try {
		return await connectStreamableHttpMCPServer(config)
	} catch (err) {
		if (config.headers && Object.keys(config.headers).length > 0) throw err
		return connectHttpAdapterMCPServer(config)
	}
}

async function connectStreamableHttpMCPServer(config: MCPServerConfig): Promise<MCPClientHandle> {
	if (!config.url) throw new Error(`HTTP MCP server "${config.name}" has no URL`)
	const transport = new StreamableHTTPClientTransport(new URL(normalizedHttpMcpUrl(config.url)), {
		requestInit: { headers: resolvedHeaders(config.headers) },
	})
	const client = new Client({ name: "clara", version: "0.1.0" })
	try {
		await client.connect(transport)
		const { tools } = await client.listTools()
		return {
			name: config.name,
			transport: "http",
			client,
			tools: tools.map((t) => ({
				name: t.name,
				inputSchema: t.inputSchema,
			})),
		}
	} catch (err) {
		await client.close().catch(() => undefined)
		throw err
	}
}

async function connectHttpAdapterMCPServer(config: MCPServerConfig): Promise<MCPClientHandle> {
	if (!config.url) throw new Error(`HTTP MCP server "${config.name}" has no URL`)
	const response = await fetch(new URL("/tools", normalizedHttpMcpUrl(config.url)), {
		headers: resolvedHeaders(config.headers),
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
		transport: "http-adapter",
		url: normalizedHttpMcpUrl(config.url),
		headers: resolvedHeaders(config.headers),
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
	const nameCounts = mcpToolNameCounts(handles)
	const tools: OpenAI.Chat.ChatCompletionTool[] = []
	for (const h of handles) {
		for (const t of h.tools) {
			tools.push({
				type: "function" as const,
				function: {
					name: exposedMcpToolName(h.name, t.name, nameCounts),
					description: mcpToolDescription(h.name, t.name),
					parameters: centralizeMcpInputSchema(h.name, t.name, t.inputSchema),
				},
			})
		}
	}
	return tools
}

function mcpToolNameCounts(handles: MCPClientHandle[]): Map<string, number> {
	const counts = new Map<string, number>()
	for (const handle of handles) {
		for (const tool of handle.tools) {
			counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
		}
	}
	return counts
}

function exposedMcpToolName(serverName: string, toolName: string, nameCounts: Map<string, number>): string {
	if ((nameCounts.get(toolName) ?? 0) <= 1) return toolName
	return `${serverName}__${toolName}`.replace(/[^a-zA-Z0-9_-]/g, "_")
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
	const nameCounts = mcpToolNameCounts(handles)
	for (const handle of handles) {
		const tool = handle.tools.find(
			(t) => t.name === toolName || exposedMcpToolName(handle.name, t.name, nameCounts) === toolName,
		)
		if (!tool) continue
		if (handle.transport === "http-adapter") {
			const result = await callMcpWithFallback(handle, toolName, args, () =>
				callHttpAdapterMCPTool(handle, tool.name, args),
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
				handle.client!.callTool({ name: tool.name, arguments: args }),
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

async function callHttpAdapterMCPTool(
	handle: MCPClientHandle,
	toolName: string,
	args: Record<string, unknown>,
): Promise<{ text: string; isError: boolean }> {
	if (!handle.url) throw new Error(`HTTP MCP server "${handle.name}" has no URL`)
	const response = await fetch(new URL("/call", handle.url), {
		method: "POST",
		headers: { ...handle.headers, "content-type": "application/json" },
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
	let baseUrl: string
	try {
		baseUrl = searchFallbackBaseUrl()
	} catch (err: unknown) {
		throw new Error(
			`SearXNG failed (${originalError.message}); browser-search config failed (${messageFromError(err)})`,
			{ cause: err },
		)
	}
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

function searchFallbackBaseUrl(): string {
	const raw = firstNonEmpty(loadDeviceSettings().browserSearchBaseUrl) ?? DEFAULT_BROWSER_SEARCH_BASE_URL
	const parsed = new URL(raw)
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("browserSearchBaseUrl must be an http(s) URL")
	}
	return parsed.toString().replace(/\/$/, "")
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
	const text = content
		.filter((c) => c.type === "text" && c.text)
		.map((c) => c.text!)
		.join("\n")
	if (text) return text
	if (result.structuredContent !== undefined) return jsonContent(result.structuredContent)
	if (content.length > 0) return jsonContent(content)
	return ""
}

function jsonContent(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2)
	} catch {
		return String(value)
	}
}

function normalizedHttpMcpUrl(raw: string): string {
	const parsed = new URL(raw)
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("HTTP MCP URL must use http(s)")
	}
	return parsed.toString().replace(/\/$/, "")
}

function resolvedHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return undefined
	const resolved: Record<string, string> = {}
	for (const [key, value] of Object.entries(headers)) {
		const name = key.trim()
		if (!name) continue
		resolved[name] = value.replace(/\$\{([^}]+)}/g, (_match, envName: string) => {
			const trimmed = envName.trim()
			const resolvedValue = envValue(trimmed)
			if (resolvedValue === undefined)
				throw new Error(`MCP header "${name}" references unset environment variable "${trimmed}"`)
			return resolvedValue
		})
	}
	return Object.keys(resolved).length ? resolved : undefined
}

let dotenvCache: Map<string, string> | null | undefined

function envValue(name: string): string | undefined {
	return process.env[name] ?? dotenvValues().get(name)
}

function dotenvValues(): Map<string, string> {
	if (dotenvCache) return dotenvCache
	dotenvCache = new Map()
	const path = join(process.cwd(), ".env")
	if (!existsSync(path)) return dotenvCache
	for (const line of readFileSync(path, "utf-8").split(/\r?\n/)) {
		const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/.exec(line)
		if (!match) continue
		dotenvCache.set(match[1], unquoteDotenvValue(match[2] ?? ""))
	}
	return dotenvCache
}

function unquoteDotenvValue(raw: string): string {
	const value = raw.trim()
	if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
		return value.slice(1, -1)
	}
	return value.replace(/\s+#.*$/, "")
}

export const __mcpTestHooks = {
	resolvedHeaders,
	resetDotenvCache() {
		dotenvCache = undefined
	},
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
