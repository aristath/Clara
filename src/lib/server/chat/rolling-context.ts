import { isRuntimeObservation } from "@clara/shared"
import { withoutArchivedReasoning, messageReference, messageReasoning } from "./message-projection"
export { withoutArchivedReasoning } from "./message-projection"
import type OpenAI from "openai"
import { estimateRequestSafetyTokens } from "./context-budget"
import {
	isRecollection,
	recollectionMessage,
	recollectionReference,
	type Recollection,
	type MemoryOmission,
} from "./related-memories"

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
function sameSource(a: Message, b: Message): boolean {
	const x = messageReference(a),
		y = messageReference(b)
	return !!x && !!y && x.sessionId === y.sessionId && x.messageId === y.messageId
}

/** Choose complete source groups, then weave evictable, deduplicated recollections into the final request. */
export function rollingContext(
	messages: Message[],
	options: {
		tools?: OpenAI.Chat.ChatCompletionTool[]
		tokenLimit: number
		protectedMessages?: Message[]
		recollections?: ReadonlyMap<number, Recollection[]>
	},
): {
	messages: Message[]
	omittedMessages: number
	safetyTokens: number
	sourceMessages: Message[]
	memoryOmissions: MemoryOmission[]
} {
	if (!Number.isFinite(options.tokenLimit) || options.tokenLimit <= 0)
		throw new Error("Invalid rolling context budget")
	// A previous projection may have recollections; they are always rebuilt from current references/text.
	messages = messages.filter((m) => !isRecollection(m))
	const protectedSet = new Set(options.protectedMessages ?? [])
	const latestUser = messages.findLast((m) => m.role === "user" && !isImageObservation(m) && !isRuntimeObservation(m))
	const groups: {
		messages: Message[]
		originals: Message[]
		protected: boolean
		cost: number
		messageId?: number
	}[] = []
	for (let index = 0; index < messages.length; index++) {
		const originals = [messages[index]]
		while (messages[index + 1]) {
			const toolGroup = originals.some((m) => m.role === "assistant" && m.tool_calls?.length)
			if (
				sameSource(originals[0], messages[index + 1]) ||
				(toolGroup && (messages[index + 1].role === "tool" || isImageObservation(messages[index + 1])))
			) {
				originals.push(messages[++index])
			} else {
				break
			}
		}
		const projected = originals
			.map(withoutArchivedReasoning)
			.filter(
				(m) =>
					!(
						m.role === "assistant" &&
						!m.tool_calls?.length &&
						!messageReasoning(m) &&
						typeof m.content === "string" &&
						!m.content.trim()
					),
			)
		groups.push({
			messages: projected,
			originals,
			cost: estimateRequestSafetyTokens(projected),
			messageId: messageReference(originals[0])?.messageId,
			protected: originals.some(
				(m) =>
					((m.role === "system" || m.role === "developer") && !isRuntimeObservation(m)) ||
					m === latestUser ||
					protectedSet.has(m),
			),
		})
	}
	const toolsCost = estimateRequestSafetyTokens([], options.tools)
	const essentialCost = toolsCost + groups.filter((g) => g.protected).reduce((n, g) => n + g.cost, 0)
	if (essentialCost >= options.tokenLimit)
		throw new Error("System instructions, tools and the current request exceed the rolling context budget")
	const retained = new Set(groups)
	const render = () => {
		const output: Message[] = [],
			seen = new Set<string>(),
			memoryOmissions: MemoryOmission[] = []
		let cost = toolsCost
		for (const group of groups) {
			if (!retained.has(group)) continue
			output.push(...group.messages)
			cost += group.cost
			if (!group.messages.length || group.messageId === undefined) continue
			for (const memory of options.recollections?.get(group.messageId) ?? []) {
				if (seen.has(memory.id)) continue
				const block = recollectionMessage(group.messageId, memory)
				// Impossible individual memories must not evict the discussion or fail a response.
				const ownOptionalCost = group.protected ? 0 : group.cost
				if (essentialCost + ownOptionalCost + estimateRequestSafetyTokens([block]) >= options.tokenLimit) {
					memoryOmissions.push({ messageId: group.messageId, memoryId: memory.id, reason: "context_window" })
					continue
				}
				output.push(block)
				cost += estimateRequestSafetyTokens([block])
				seen.add(memory.id)
			}
		}
		return { output, memoryOmissions, cost }
	}
	let current = render(),
		omittedMessages = 0
	// Re-render after each source eviction: a duplicate's later association may now become eligible.
	for (const group of groups) {
		if (current.cost < options.tokenLimit) break
		if (group.protected) continue
		retained.delete(group)
		omittedMessages += group.messages.length
		if (group.messageId !== undefined && options.recollections?.get(group.messageId)?.length) current = render()
		else current.cost -= group.cost
	}
	current = render()
	// Only essential groups remain. Omit whole recollections as needed, never their triggering request.
	if (current.cost >= options.tokenLimit) {
		let cost = toolsCost + [...retained].reduce((n, g) => n + g.cost, 0)
		const selected: Message[] = []
		for (const message of current.output) {
			if (isRecollection(message)) {
				const blockCost = estimateRequestSafetyTokens([message])
				if (cost + blockCost >= options.tokenLimit) {
					const reference = recollectionReference(message)!
					current.memoryOmissions.push({ ...reference, reason: "context_window" })
					continue
				}
				cost += blockCost
			}
			selected.push(message)
		}
		current.output = selected
		current.cost = estimateRequestSafetyTokens(selected, options.tools)
	}
	current.cost = estimateRequestSafetyTokens(current.output, options.tools)
	if (current.cost >= options.tokenLimit)
		throw new Error("System instructions, tools and the current request exceed the rolling context budget")
	return {
		messages: current.output,
		omittedMessages,
		safetyTokens: current.cost,
		sourceMessages: groups.flatMap((g) => (retained.has(g) ? g.originals : [])),
		memoryOmissions: current.memoryOmissions,
	}
}
