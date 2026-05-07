import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { MCPServerConfig } from "../settings"
import type OpenAI from "openai"

export type { MCPServerConfig }
const MCP_TOOL_TIMEOUT_MS = 60_000

export interface MCPClientHandle {
	name: string
	client: Client
	tools: Array<{ name: string; description?: string; inputSchema: unknown }>
}

export async function connectMCPServer(config: MCPServerConfig): Promise<MCPClientHandle> {
	const transport = new StdioClientTransport({
		command: config.command,
		args: config.args ?? [],
		env: config.env ? { ...process.env, ...config.env } as Record<string, string> : undefined,
	})

	const client = new Client({ name: "assistant", version: "0.1.0" })
	await client.connect(transport)

	const { tools } = await client.listTools()

	return {
		name: config.name,
		client,
		tools: tools.map((t) => ({
			name: t.name,
			description: t.description,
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
						description: t.description,
						parameters: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
					},
				},
			})
		}
	}
	return Array.from(seen.values()).map((v) => v.tool)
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
			`MCP tool "${toolName}" timed out after ${MCP_TOOL_TIMEOUT_MS / 1000}s`,
		)
		const content = Array.isArray(result.content) ? result.content as Array<{ type: string; text?: string }> : []
		const text = content
			.filter((c) => c.type === "text" && c.text)
			.map((c) => c.text!)
			.join("\n")
		if (result.isError) throw new Error(text || `Tool "${toolName}" returned an error`)
		return text
	}
	return `Tool "${toolName}" not found in any connected MCP server`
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
