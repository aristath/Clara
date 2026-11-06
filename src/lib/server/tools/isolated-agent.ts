import type OpenAI from "openai"
import { loadSettings } from "../core/settings"
import { beginAgentWork } from "../core/agent-busy"
import { resolveAgent } from "../instructions/agents"
import { createChatCompletion, fetchModelContextWindow } from "../integrations/llm"
import { routeModel } from "../llm/model-routing"
import { responseCall } from "../llm/response-engine"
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
		const route = await routeModel(settings, {
			kind: "isolated",
			selectedEffort: optionalStringArg(args.reasoning_effort, "reasoning_effort"),
			agentTemperature: agent?.temperature,
		})
		const request = responseCall<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming>("isolated-request", [
			{
				model: route.model,
				reasoningEffort: route.effectiveReasoningEffort,
				contextWindow,
				temperature: route.effectiveTemperature,
				messages: [
					...(agent ? [{ role: "system", content: agent.systemPrompt }] : []),
					{ role: "user", content: prompt },
				],
			},
		])
		const response = await createChatCompletion(route.client, request, { signal, maxRetries: 0 })
		const choice = response.choices[0]
		if (choice?.finish_reason !== "stop" || !choice.message.content?.trim())
			throw new Error("Agent did not return a complete response; its input remains stored in the job")
		return choice.message.content
	} finally {
		release()
	}
}
