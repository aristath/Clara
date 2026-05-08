import type OpenAI from "openai"
import { createLLMClient } from "../integrations/llm"
import { loadSettings } from "../core/settings"
import { toOpenAITools, callMCPTool } from "../integrations/mcp"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { getBuiltinToolDefinitions, callBuiltinTool, type ToolContext, type AgentRunOpts } from "../tools/registry"
import { resolveAgent } from "../instructions/agents"
import { loadIdentity } from "../core/identity"
import { listSkills } from "../instructions/skills"
import { extractXmlToolCalls, stripXmlToolCalls } from "../llm/xml-tool-calls"
import { ThinkTagWrapper } from "./think-wrapper"
import { defaultWorkspace, expandPaths, expandSettings } from "../core/workspace"
import { userDataDir } from "../core/users"
import { messageParamText, toOpenAIMessage, type IncomingChatMessage } from "./messages"
import { buildMemoryContext } from "../memory/context"
import { queueChatEmbeddingIndex } from "./search"
import { beginAgentWork } from "../core/agent-busy"
import { wakeScheduler } from "../scheduling/scheduler"
import { normalizeRunMode, runModeInstruction, type RunMode } from "$lib/run-mode"
import { errorMessage, isAbortError } from "$lib/errors"
import {
	emitChatActivity,
	emitRun,
	finishRun,
	maybePersistAssistant,
	persistAssistant,
	type ChatRun,
} from "./run-state"

const COMPACT_SENTINEL = "__COMPACT__:"
const ERROR_SENTINEL = "__ERROR__:"
const MAX_TOOL_ITERATIONS = 25

interface ChatChunkUsage {
	total_tokens?: unknown
}

interface ChatChunkWithUsage {
	usage?: ChatChunkUsage
}

interface DeltaWithReasoning {
	reasoning_content?: unknown
}

export interface ChatRequestBody {
	messages: IncomingChatMessage[]
	agentId?: string
	temperature?: number
	sessionId?: string
	mode?: RunMode
}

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
	signal?: AbortSignal,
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
	}, { signal })

	const summary = result.choices[0]?.message?.content ?? ""
	return [
		{ role: "user" as const, content: "[Previous conversation has been summarized to free up context.]" },
		{ role: "assistant" as const, content: `Summary of our conversation so far:\n\n${summary}` },
	]
}

export async function executeChatRun(run: ChatRun, body: ChatRequestBody): Promise<void> {
	const finishAgentWork = beginAgentWork("chat", run.id)
	const { messages, agentId, temperature } = body
	const runMode = normalizeRunMode(body.mode)
	const signal = run.abort.signal

	try {
		const settings = expandSettings(await loadSettings())
		if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")
		emitChatActivity(run, "chat.started", {
			agentId,
			mode: runMode,
			model: settings.defaultModel,
			messageCount: messages.length,
		})

		const agent = agentId ? await resolveAgent(agentId) : null
		if (agentId && !agent) throw new Error(`Agent '${agentId}' not found`)

		// Client-supplied temperature wins; otherwise fall back to the agent default.
		const effectiveTemperature = typeof temperature === "number" ? temperature : agent?.temperature
		const cleanMessages = await Promise.all(messages.map((message) => toOpenAIMessage(message, { model: settings.defaultModel })))

		const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
		const mcpHandles = await getOrCreatePool(settings.mcpServers ?? [])
		const skills = await listSkills()
		async function agentRunner(prompt: string, opts?: AgentRunOpts): Promise<string> {
			let systemPrompt = opts?.systemPrompt
			let effectiveSubTemperature: number | undefined
			if (opts?.agent) {
				const resolved = await resolveAgent(opts.agent)
				if (!resolved) throw new Error(`Agent "${opts.agent}" not found`)
				systemPrompt = resolved.systemPrompt
				effectiveSubTemperature = resolved.temperature
			}
			const subMessages: OpenAI.Chat.ChatCompletionMessageParam[] = []
			if (systemPrompt?.trim()) subMessages.push({ role: "system", content: systemPrompt })
			subMessages.push({ role: "user", content: prompt })
			const result = await client.chat.completions.create({
				model: settings.defaultModel,
				messages: subMessages,
				temperature: effectiveSubTemperature,
			}, { signal })
			return result.choices[0]?.message?.content?.trim() ?? ""
		}
		const toolCtx: ToolContext = { skills: skills.length > 0 ? skills : undefined, agentRunner }
		const tools = [...getBuiltinToolDefinitions(toolCtx), ...toOpenAITools(mcpHandles)]

		const workspace = settings.workspace || defaultWorkspace()
		const datePrefix = `Today's date and time is ${new Date().toISOString()}.`
		const workspaceNote = `Your workspace is ${workspace}. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.`
		const imageNote = "When the user asks to edit an attached image, use the provided local_path for that image. Prefer edit_image for deterministic edits such as cropping, resizing, recoloring, compositing, annotation, cleanup, filters, and format conversion. Use attach_image for images created by other tools or scripts so the result is displayed in chat."
		const baseSystem = `${datePrefix}\n${workspaceNote}\n${imageNote}\n${runModeInstruction(runMode)}`
		const systemParts = [baseSystem]
		if (agent?.systemPrompt) systemParts.push(agent.systemPrompt)

		const memoryContext = await buildMemoryContext(settings, cleanMessages)
		if (memoryContext) systemParts.push(memoryContext)

		// Chat-only identity: SOUL describes the agent, USER describes the user.
		// Task execution intentionally does not load these.
		const identity = await loadIdentity()
		if (identity.soul.trim()) {
			systemParts.push(`# SOUL.md — your identity (stored at ${userDataDir()}/identity/SOUL.md; use this exact path to read or edit it)\n\n${identity.soul}`)
		}
		if (identity.user.trim()) {
			systemParts.push(`# USER.md — what you know about the user (stored at ${userDataDir()}/identity/USER.md; use this exact path to read or edit it)\n\n${identity.user}`)
		}

		const systemMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [{
			role: "system",
			content: systemParts.join("\n\n"),
		}]

		let currentMessages = [...systemMessages, ...cleanMessages]
		let lastAssistantContent = ""
		let fullAssistantContent = ""
		let lastUsageTokens = 0
		let terminalError: string | null = null
		let tokenSeq = 0

		let iterations = 0
		while (true) {
			if (signal.aborted) {
				emitChatActivity(run, "chat.cancelled")
				finishRun(run, "cancelled")
				return
			}
			if (iterations++ >= MAX_TOOL_ITERATIONS) {
				terminalError = `tool-call loop exceeded ${MAX_TOOL_ITERATIONS} iterations`
				const chunk = `\n${ERROR_SENTINEL}${terminalError}`
				emitRun(run, chunk)
				fullAssistantContent += chunk
				break
			}
			const requestIndex = iterations
			emitChatActivity(run, "llm.request.started", {
				model: settings.defaultModel,
				requestIndex,
				phase: "prefill",
			})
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
			let sawFirstToken = false

			const emitToken = (channel: "reasoning" | "content", text: string) => {
				if (!sawFirstToken) {
					sawFirstToken = true
					emitChatActivity(run, "llm.first_token", {
						model: settings.defaultModel,
						requestIndex,
						channel,
						tokenSeq: tokenSeq + 1,
					})
				}
				emitChatActivity(run, "llm.token", {
					model: settings.defaultModel,
					requestIndex,
					channel,
					tokenSeq: ++tokenSeq,
					text,
				})
			}

			for await (const chunk of res) {
				const usage = (chunk as ChatChunkWithUsage).usage
				if (typeof usage?.total_tokens === "number" && usage.total_tokens > 0) lastUsageTokens = usage.total_tokens

				const delta = chunk.choices[0]?.delta

				const reasoning = delta ? (delta as DeltaWithReasoning).reasoning_content : undefined
				if (typeof reasoning === "string" && reasoning) {
					emitToken("reasoning", reasoning)
					const wrapped = thinkWrapper.push("reasoning", reasoning)
					assistantContent += wrapped
					fullAssistantContent += wrapped
					emitRun(run, wrapped)
					if (run.sessionId) maybePersistAssistant(run, fullAssistantContent)
				}

				if (delta?.content) {
					emitToken("content", delta.content)
					const wrapped = thinkWrapper.push("content", delta.content)
					assistantContent += wrapped
					fullAssistantContent += wrapped
					emitRun(run, wrapped)
					if (run.sessionId) maybePersistAssistant(run, fullAssistantContent)
				}

				if (delta?.tool_calls) {
					for (const tc of delta.tool_calls) {
						emitChatActivity(run, "tool.call.delta", {
							requestIndex,
							callIndex: tc.index,
							toolCallId: tc.id,
							nameDelta: tc.function?.name,
							argumentsDelta: tc.function?.arguments,
						})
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
			emitChatActivity(run, "llm.request.finished", {
				model: settings.defaultModel,
				requestIndex,
				sawFirstToken,
				totalTokens: lastUsageTokens || undefined,
			})

			const tail = thinkWrapper.finalize()
			if (tail) {
				assistantContent += tail
				fullAssistantContent += tail
				emitRun(run, tail)
				if (run.sessionId) maybePersistAssistant(run, fullAssistantContent)
			}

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

			if (toolCalls.length === 0) {
				lastAssistantContent = assistantContent
				break
			}

			const toolNames = toolCalls.map((tc) => tc.function?.name).filter(Boolean).join(", ")
			const toolChunk = `\n[calling tools: ${toolNames}]\n`
			emitRun(run, toolChunk)
			fullAssistantContent += toolChunk
			if (run.sessionId) maybePersistAssistant(run, fullAssistantContent)

			currentMessages.push({
				role: "assistant",
				content: assistantContent || null,
				tool_calls: toolCalls.map((tc) => ({
					id: tc.id!,
					type: "function" as const,
					function: { name: tc.function!.name!, arguments: tc.function!.arguments ?? "{}" },
				})),
			})

			for (const tc of toolCalls) {
				let result: string
				const name = tc.function!.name!
				const rawArguments = tc.function?.arguments ?? "{}"
				let expandedArgs: Record<string, unknown> = {}
				let startedEmitted = false
				try {
					expandedArgs = expandPaths(JSON.parse(rawArguments), workspace) as Record<string, unknown>
					emitChatActivity(run, "tool.call.started", {
						requestIndex,
						toolCallId: tc.id,
						name,
						rawArguments,
						arguments: expandedArgs,
					})
					startedEmitted = true
					result = (await callBuiltinTool(name, expandedArgs, toolCtx)) ?? (await callMCPTool(mcpHandles, name, expandedArgs))
				} catch (err: unknown) {
					const message = errorMessage(err)
					result = `Error: ${message}`
					if (!startedEmitted) {
						emitChatActivity(run, "tool.call.started", {
							requestIndex,
							toolCallId: tc.id,
							name,
							rawArguments,
							arguments: expandedArgs,
							error: message,
						})
					}
				}
				emitChatActivity(run, "tool.call.finished", {
					requestIndex,
					toolCallId: tc.id,
					name,
					result,
					error: result.startsWith("Error: ") ? result.slice("Error: ".length) : undefined,
				})
				currentMessages.push({ role: "tool", tool_call_id: tc.id!, content: result })
			}
		}

		if (terminalError) {
			if (run.sessionId) persistAssistant(run, fullAssistantContent)
			emitChatActivity(run, "chat.failed", { error: terminalError })
			finishRun(run, "error", terminalError)
			return
		}

		const contextSize = settings.contextSize ?? 0
		if (contextSize > 0) {
			const messagesWithFinal = [...currentMessages, { role: "assistant" as const, content: lastAssistantContent }]
			const tokenCount = lastUsageTokens || estimateTokens(messagesWithFinal)
			if (tokenCount >= contextSize * 0.8) {
				try {
					const compacted = await compactConversation(client, settings.defaultModel, currentMessages, lastAssistantContent, signal)
					const payload = Buffer.from(JSON.stringify(compacted)).toString("base64")
					emitRun(run, `\n${COMPACT_SENTINEL}${payload}\n`)
				} catch (err: unknown) {
					console.error("Context compaction failed:", errorMessage(err))
				}
			}
		}

		if (run.sessionId) persistAssistant(run, fullAssistantContent)
		if (run.sessionId) queueChatEmbeddingIndex()
		emitChatActivity(run, "chat.finished", { status: "done" })
		finishRun(run, "done")
	} catch (err: unknown) {
		if (isAbortError(err) || signal.aborted) {
			if (run.sessionId) persistAssistant(run, run.assistantContent)
			if (run.sessionId) queueChatEmbeddingIndex()
			emitChatActivity(run, "chat.cancelled")
			finishRun(run, "cancelled")
			return
		}
		const message = errorMessage(err)
		const errorChunk = `\n${ERROR_SENTINEL}${message}`
		emitRun(run, errorChunk)
		if (run.sessionId) persistAssistant(run, run.assistantContent)
		if (run.sessionId) queueChatEmbeddingIndex()
		emitChatActivity(run, "chat.failed", { error: message })
		finishRun(run, "error", message)
	} finally {
		finishAgentWork()
		wakeScheduler()
	}
}
