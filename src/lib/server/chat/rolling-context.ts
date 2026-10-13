import { reasoningSegments } from "./reasoning-text"
import type OpenAI from "openai"
import { estimateRequestSafetyTokens } from "./context-budget"

type Message = OpenAI.Chat.ChatCompletionMessageParam

function isImageObservation(message: Message): boolean {
	return (
		message.role === "user" &&
		Array.isArray(message.content) &&
		message.content.some(
			(part) =>
				part.type === "text" && part.text.startsWith("Tool image observation (not a new user instruction):"),
		)
	)
}

/** Remove archived reasoning from the model projection; the transcript is unchanged. */
export function withoutArchivedReasoning(message: Message): Message {
	if (message.role !== "assistant" || typeof message.content !== "string") return message
	const content = reasoningSegments(message.content, true)
		.filter((segment) => segment.type === "MESSAGE")
		.map((segment) => segment.body)
		.join("")
	return content === message.content ? message : { ...message, content }
}

/** Keep a recent window, dropping the oldest optional exchanges without summaries or persistent snapshots. */
export function rollingContext(
	messages: Message[],
	options: {
		tools?: OpenAI.Chat.ChatCompletionTool[]
		tokenLimit: number
		protectedMessages?: Message[]
	},
): { messages: Message[]; omittedMessages: number; safetyTokens: number; sourceMessages: Message[] } {
	if (!Number.isFinite(options.tokenLimit) || options.tokenLimit <= 0)
		throw new Error("Invalid rolling context budget")
	const protectedSet = new Set(options.protectedMessages ?? [])
	const latestUser = messages.findLast((message) => message.role === "user" && !isImageObservation(message))
	const groups: { messages: Message[]; originals: Message[]; protected: boolean; cost: number }[] = []
	for (let index = 0; index < messages.length; index++) {
		const originals = [messages[index]]
		if (
			messages[index].role === "assistant" &&
			(messages[index] as OpenAI.Chat.ChatCompletionAssistantMessageParam).tool_calls?.length
		) {
			while (
				messages[index + 1]?.role === "tool" ||
				(messages[index + 1] && isImageObservation(messages[index + 1]))
			)
				originals.push(messages[++index])
		}
		const projected = originals
			.map(withoutArchivedReasoning)
			.filter(
				(message) =>
					!(
						message.role === "assistant" &&
						!message.tool_calls?.length &&
						typeof message.content === "string" &&
						!message.content.trim()
					),
			)
		groups.push({
			messages: projected,
			originals,
			cost: estimateRequestSafetyTokens(projected),
			protected: originals.some(
				(message) =>
					message.role === "system" ||
					message.role === "developer" ||
					message === latestUser ||
					protectedSet.has(message),
			),
		})
	}
	const retained = new Set(groups)
	let omittedMessages = 0
	const candidate = () => groups.flatMap((group) => (retained.has(group) ? group.messages : []))
	let safetyTokens =
		estimateRequestSafetyTokens([], options.tools) + groups.reduce((total, group) => total + group.cost, 0)
	for (const group of groups) {
		if (safetyTokens < options.tokenLimit) break
		if (group.protected) continue
		retained.delete(group)
		omittedMessages += group.messages.length
		safetyTokens -= group.cost
	}
	const selected = candidate()
	// Verify the final request with the unchanged estimator; each group was counted only once while selecting it.
	safetyTokens = estimateRequestSafetyTokens(selected, options.tools)
	if (safetyTokens >= options.tokenLimit)
		throw new Error("System instructions, tools and the current request exceed the rolling context budget")
	return {
		messages: selected,
		omittedMessages,
		safetyTokens,
		sourceMessages: groups.flatMap((group) => (retained.has(group) ? group.originals : [])),
	}
}
