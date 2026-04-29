import { error } from "@sveltejs/kit"
import { createLLMClient } from "$lib/server/llm"
import { loadSettings } from "$lib/server/settings"
import { connectAllMCPServers, disconnectAllMCPServers, toOpenAITools, callMCPTool } from "$lib/server/mcp"
import { getBuiltinToolDefinitions, callBuiltinTool } from "$lib/server/tools"
import type OpenAI from "openai"

export async function POST({ request }) {
	const { messages }: { messages: OpenAI.Chat.ChatCompletionMessageParam[] } = await request.json()

	const settings = await loadSettings()
	if (!settings.defaultModel) error(400, "No model selected — configure one in settings")

	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const mcpHandles = await connectAllMCPServers(settings.mcpServers ?? [])
	const tools = [...getBuiltinToolDefinitions(), ...toOpenAITools(mcpHandles)]

	const encoder = new TextEncoder()

	const readable = new ReadableStream({
		async start(controller) {
			try {
				let currentMessages = [...messages]

				while (true) {
					const res = await client.chat.completions.create({
						model: settings.defaultModel,
						messages: currentMessages,
						tools: tools.length > 0 ? tools : undefined,
						stream: true,
					})

					let assistantContent = ""
					let toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[] = []

					for await (const chunk of res) {
						const delta = chunk.choices[0]?.delta

						// Stream text content to the client
						if (delta?.content) {
							assistantContent += delta.content
							controller.enqueue(encoder.encode(delta.content))
						}

						// Accumulate tool call deltas
						if (delta?.tool_calls) {
							for (const tc of delta.tool_calls) {
								const existing = toolCalls[tc.index]
								if (!existing) {
									toolCalls[tc.index] = { ...tc }
								} else {
									existing.function = existing.function ?? {}
									existing.function.arguments = (existing.function.arguments ?? "") + (tc.function?.arguments ?? "")
									existing.function.name = existing.function.name ?? tc.function?.name
								}
							}
						}
					}

					// If no tool calls, we're done
					if (toolCalls.length === 0) break

					// Notify the client that tool calls are happening
					const toolNames = toolCalls.map((tc) => tc.function?.name).filter(Boolean).join(", ")
					controller.enqueue(encoder.encode(`\n[calling tools: ${toolNames}]\n`))

					// Build the assistant message with tool calls
					currentMessages.push({
						role: "assistant",
						content: assistantContent || null,
						tool_calls: toolCalls.map((tc) => ({
							id: tc.id!,
							type: "function" as const,
							function: { name: tc.function!.name!, arguments: tc.function!.arguments ?? "{}" },
						})),
					})

					// Execute each tool and add results
					for (const tc of toolCalls) {
						let result: string
						try {
							const args = JSON.parse(tc.function?.arguments ?? "{}")
							result = (await callBuiltinTool(tc.function!.name!, args)) ?? (await callMCPTool(mcpHandles, tc.function!.name!, args))
						} catch (err: any) {
							result = `Error: ${err.message}`
						}
						currentMessages.push({ role: "tool", tool_call_id: tc.id!, content: result })
					}

					// Loop back for the next LLM response after tool results
				}
			} finally {
				controller.close()
				await disconnectAllMCPServers(mcpHandles)
			}
		},
	})

	return new Response(readable, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
		},
	})
}
