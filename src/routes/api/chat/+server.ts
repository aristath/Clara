import { error, type RequestEvent } from "@sveltejs/kit"
import { createLLMClient } from "$lib/server/llm"
import { loadSettings } from "$lib/server/settings"
import { toOpenAITools, callMCPTool } from "$lib/server/mcp"
import { getOrCreatePool } from "$lib/server/mcp-pool"
import { getBuiltinToolDefinitions, callBuiltinTool, type ToolContext } from "$lib/server/tools"
import { resolveAgent } from "$lib/server/agents"
import { loadIdentity } from "$lib/server/identity"
import { listSkills } from "$lib/server/skills"
import { extractXmlToolCalls, stripXmlToolCalls } from "$lib/server/xml-tool-calls"
import { ThinkTagWrapper } from "$lib/server/think-wrapper"
import { expandPaths, expandSettings, WORKSPACE_DIR } from "$lib/server/workspace"
import { messageParamText, toOpenAIMessage, type IncomingChatMessage } from "$lib/server/chat-messages"
import type OpenAI from "openai"

const COMPACT_SENTINEL = "__COMPACT__:"
const ERROR_SENTINEL = "__ERROR__:"
const MAX_TOOL_ITERATIONS = 25

function estimateTokens(messages: OpenAI.Chat.ChatCompletionMessageParam[]): number {
	let chars = 0
	for (const m of messages) {
		if (typeof m.content === "string") {
			chars += m.content.length
		} else if (Array.isArray(m.content)) {
			for (const part of m.content) {
				if (typeof part === "object" && "text" in part) chars += (part as { text: string }).text.length
			}
		}
	}
	return Math.ceil(chars / 3.5)
}

function compactableLine(message: OpenAI.Chat.ChatCompletionMessageParam): string | null {
	if (message.role !== "user" && message.role !== "assistant") return null
	const text = messageParamText(message).replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*/g, "").trim()
	if (!text) return null
	return `${message.role === "user" ? "User" : "Assistant"}: ${text}`
}

async function compactConversation(
	client: OpenAI,
	model: string,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	lastAssistantContent: string,
): Promise<{ role: "user" | "assistant"; content: string }[]> {
	const allMessages = [...messages, { role: "assistant" as const, content: lastAssistantContent }]
	const turns = allMessages
		.map(compactableLine)
		.filter((line): line is string => Boolean(line))
		.join("\n\n")

	const result = await client.chat.completions.create({
		model,
		messages: [{
			role: "user",
			content: `Summarize the following conversation comprehensively. Capture all topics, questions, answers, decisions, and context needed to continue naturally. Do not omit important details.\n\n---\n${turns}\n---`,
		}],
	})

	const summary = result.choices[0]?.message?.content ?? ""
	return [
		{ role: "user" as const, content: "[Previous conversation has been summarized to free up context.]" },
		{ role: "assistant" as const, content: `Summary of our conversation so far:\n\n${summary}` },
	]
}

export async function POST({ request }: RequestEvent) {
	const { messages, agentId, temperature }: { messages: IncomingChatMessage[]; agentId?: string; temperature?: number } = await request.json()
	const signal = request.signal

	const settings = expandSettings(await loadSettings())
	if (!settings.defaultModel) error(400, "No model selected — configure one in settings")

	const agent = agentId ? await resolveAgent(agentId) : null
	if (agentId && !agent) error(400, `Agent '${agentId}' not found`)

	// Client-supplied temperature wins; otherwise fall back to the agent default.
	const effectiveTemperature = typeof temperature === "number" ? temperature : agent?.temperature

	const cleanMessages = await Promise.all(messages.map(toOpenAIMessage))

	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const mcpHandles = await getOrCreatePool(settings.mcpServers ?? [])
	const skills = await listSkills()
	const toolCtx: ToolContext = { skills: skills.length > 0 ? skills : undefined }
	const tools = [...getBuiltinToolDefinitions(toolCtx), ...toOpenAITools(mcpHandles)]

	const workspace = settings.workspace || WORKSPACE_DIR
	const datePrefix = `Today's date and time is ${new Date().toISOString()}.`
	const workspaceNote = `Your workspace is ${workspace}. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.`
	const imageNote = "When the user asks to edit an attached image, use the provided local_path for that image. Prefer edit_image for deterministic edits such as cropping, resizing, recoloring, compositing, annotation, cleanup, filters, and format conversion. Use attach_image for images created by other tools or scripts so the result is displayed in chat."
	const baseSystem = `${datePrefix}\n${workspaceNote}\n${imageNote}`
	const systemParts = [baseSystem]
	if (agent?.systemPrompt) systemParts.push(agent.systemPrompt)

	// Chat-only identity: SOUL describes the agent, USER describes the user.
	// Workflow executor intentionally does not load these.
	const identity = await loadIdentity()
	if (identity.soul.trim()) {
		systemParts.push(`# SOUL.md — your identity (stored at ~/.assistant/identity/SOUL.md; use this exact path to read or edit it)\n\n${identity.soul}`)
	}
	if (identity.user.trim()) {
		systemParts.push(`# USER.md — what you know about the user (stored at ~/.assistant/identity/USER.md; use this exact path to read or edit it)\n\n${identity.user}`)
	}

	const systemMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [{
		role: "system",
		content: systemParts.join("\n\n"),
	}]

	const encoder = new TextEncoder()

	const readable = new ReadableStream({
		async start(controller) {
			try {
				let currentMessages = [...systemMessages, ...cleanMessages]
				let lastAssistantContent = ""
				let lastUsageTokens = 0

				let iterations = 0
				while (true) {
					if (signal.aborted) break
					if (iterations++ >= MAX_TOOL_ITERATIONS) {
						controller.enqueue(encoder.encode(`\n${ERROR_SENTINEL}tool-call loop exceeded ${MAX_TOOL_ITERATIONS} iterations`))
						break
					}
					const res = await client.chat.completions.create({
						model: settings.defaultModel,
						messages: currentMessages,
						tools: tools.length > 0 ? tools : undefined,
						stream: true as const,
						stream_options: { include_usage: true },
						temperature: effectiveTemperature,
					}, { signal })

					let assistantContent = ""
					let toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[] = []
					const thinkWrapper = new ThinkTagWrapper()

					for await (const chunk of res) {
						const usage = (chunk as any).usage
						if (usage?.total_tokens) lastUsageTokens = usage.total_tokens

						const delta = chunk.choices[0]?.delta

						// Stream reasoning tokens wrapped in <think> tags
						const reasoning = (delta as any)?.reasoning_content
						if (reasoning) {
							const wrapped = thinkWrapper.push("reasoning", reasoning)
							assistantContent += wrapped
							controller.enqueue(encoder.encode(wrapped))
						}

						// Stream text content to the client
						if (delta?.content) {
							const wrapped = thinkWrapper.push("content", delta.content)
							assistantContent += wrapped
							controller.enqueue(encoder.encode(wrapped))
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

					// Close any dangling <think> before tool execution / next round
					const tail = thinkWrapper.finalize()
					if (tail) {
						assistantContent += tail
						controller.enqueue(encoder.encode(tail))
					}

					// Recover XML tool calls from models that don't emit native tool calls
					if (toolCalls.length === 0 && assistantContent.includes("<tool_call>")) {
						const xmlCalls = extractXmlToolCalls(assistantContent)
						if (xmlCalls.length > 0) {
							assistantContent = stripXmlToolCalls(assistantContent)
							for (let i = 0; i < xmlCalls.length; i++) {
								toolCalls[i] = {
									index: i,
									id: xmlCalls[i].id,
									type: "function",
									function: { name: xmlCalls[i].name, arguments: xmlCalls[i].arguments },
								}
							}
						}
					}

					// If no tool calls, we're done streaming
					if (toolCalls.length === 0) {
						lastAssistantContent = assistantContent
						break
					}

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
							const args = expandPaths(JSON.parse(tc.function?.arguments ?? "{}"), workspace)
							result = (await callBuiltinTool(tc.function!.name!, args, toolCtx)) ?? (await callMCPTool(mcpHandles, tc.function!.name!, args))
						} catch (err: any) {
							result = `Error: ${err.message}`
						}
						currentMessages.push({ role: "tool", tool_call_id: tc.id!, content: result })
					}

					// Loop back for the next LLM response after tool results
				}

				// Context compaction check
				const contextSize = settings.contextSize ?? 0
				if (contextSize > 0) {
					const messagesWithFinal = [...currentMessages, { role: "assistant" as const, content: lastAssistantContent }]
					const tokenCount = lastUsageTokens || estimateTokens(messagesWithFinal)
					if (tokenCount >= contextSize * 0.8) {
						try {
							const compacted = await compactConversation(client, settings.defaultModel, currentMessages, lastAssistantContent)
							const payload = Buffer.from(JSON.stringify(compacted)).toString("base64")
							controller.enqueue(encoder.encode(`\n${COMPACT_SENTINEL}${payload}\n`))
						} catch (err: any) {
							console.error("Context compaction failed:", err.message)
						}
					}
				}
			} catch (err: any) {
				if (err?.name !== "AbortError") {
					controller.enqueue(encoder.encode(`\n${ERROR_SENTINEL}${err.message}`))
				}
			} finally {
				controller.close()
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
