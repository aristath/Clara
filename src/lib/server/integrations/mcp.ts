import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { MCPServerConfig } from "$lib/types/settings"
import type OpenAI from "openai"
import { llmString, maybeLlmString } from "../llm/strings"

const MCP_TOOL_TIMEOUT_MS = 60_000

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
		if (result.isError) throw new Error(text || llmString("tool_results.mcp.returned_error", { tool_name: toolName }))
		return text
	}
	return llmString("tool_results.mcp.not_found", { tool_name: toolName })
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
