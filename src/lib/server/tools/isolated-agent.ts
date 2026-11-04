import { resolveWorkerReasoningEffort } from "@clara/shared"
import type OpenAI from "openai"
import { loadSettings } from "../core/settings"
import { beginAgentWork } from "../core/agent-busy"
import { resolveAgent } from "../instructions/agents"
import { createLLMClient, createChatCompletion, fetchModelContextWindow } from "../integrations/llm"
import { budgetModelRequest } from "../chat/model-request"
import { optionalStringArg, requiredStringArg } from "./types"

/** A stateless request: named Markdown instructions and the supplied prompt only. */
export async function isolatedAgent(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
	const prompt = requiredStringArg(args.prompt, "prompt")
	const id = optionalStringArg(args.agent, "agent")
	const agent = id ? await resolveAgent(id, { skills: false }) : null
	if (id && !agent) throw new Error(`Agent '${id}' not found`)
	const settings = await loadSettings()
	const release = beginAgentWork("review", "isolated-agent")
	try {
		const contextWindow = await fetchModelContextWindow(
			settings.llmBaseUrl,
			settings.llmApiKey,
			settings.defaultModel,
			signal ?? new AbortController().signal,
		)
		const effort = resolveWorkerReasoningEffort(
			settings,
			optionalStringArg(args.reasoning_effort, "reasoning_effort"),
		)
		const request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
			model: settings.defaultModel,
			stream: false,
			temperature: agent?.temperature,
			...(effort === "off"
				? { chat_template_kwargs: { enable_thinking: false } }
				: effort
					? {
							reasoning_effort:
								effort as OpenAI.Chat.ChatCompletionCreateParamsNonStreaming["reasoning_effort"],
						}
					: {}),
			messages: [
				...(agent ? [{ role: "system" as const, content: agent.systemPrompt }] : []),
				{ role: "user", content: prompt },
			],
		}
		budgetModelRequest(request, { contextWindow })
		const response = await createChatCompletion(
			createLLMClient(settings.llmBaseUrl, settings.llmApiKey, "normal"),
			request,
			{ signal, maxRetries: 0 },
		)
		const choice = response.choices[0]
		if (choice?.finish_reason !== "stop" || !choice.message.content?.trim())
			throw new Error("Agent did not return a complete response; its input remains stored in the job")
		return choice.message.content
	} finally {
		release()
	}
}
