import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { MCPServerConfig } from "./settings"
import type OpenAI from "openai"

export type { MCPServerConfig }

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
	return handles.flatMap((h) =>
		h.tools.map((t) => ({
			type: "function" as const,
			function: {
				name: t.name,
				description: t.description,
				parameters: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
			},
		}))
	)
}

export async function callMCPTool(
	handles: MCPClientHandle[],
	toolName: string,
	args: Record<string, unknown>
): Promise<string> {
	for (const handle of handles) {
		const tool = handle.tools.find((t) => t.name === toolName)
		if (!tool) continue
		const result = await handle.client.callTool({ name: toolName, arguments: args })
		const content = result.content as Array<{ type: string; text?: string }>
		const text = content
			.filter((c) => c.type === "text" && c.text)
			.map((c) => c.text!)
			.join("\n")
		if (result.isError) throw new Error(text || `Tool "${toolName}" returned an error`)
		return text
	}
	return `Tool "${toolName}" not found in any connected MCP server`
}
