import type OpenAI from "openai"
import { contextSafetyMargin, estimateRequestSafetyTokens } from "./compaction"

type Message = OpenAI.Chat.ChatCompletionMessageParam
const RECOVERY_NOTICE_PREFIX = "[Clara context recovery] "
const RECOVERY_NOTICE_END = "\n[End Clara context recovery]"

interface MessageGroup {
	messages: Message[]
	original: Message[]
	pinned: boolean
	protected: boolean
	turn: number
}

export interface ContextFallbackOptions {
	contextWindow: number
	tokenLimit?: number
	tools?: OpenAI.Chat.ChatCompletionTool[]
	/** The current request and steering messages must survive recovery verbatim. */
	protectedMessages?: Message[]
	historyReference?: string
}

export interface BoundedContextResult {
	messages: Message[]
	safetyTokens: number
	omittedMessages: number
	reducedMessages: number
}

/** Emergency request projection only. Never writes or replaces stored chat history. */
export function recoverBoundedContext(messages: Message[], options: ContextFallbackOptions): BoundedContextResult {
	const limit = Math.min(
		options.tokenLimit ?? Math.floor(options.contextWindow * 0.75),
		options.contextWindow - contextSafetyMargin(options.contextWindow),
	)
	const originalTokens = estimateRequestSafetyTokens(messages, options.tools)
	if (originalTokens < limit)
		return { messages, safetyTokens: originalTokens, omittedMessages: 0, reducedMessages: 0 }
	const latestUser = messages.findLast((message) => message.role === "user")
	const protectedKeys = new Set([...(options.protectedMessages ?? []), ...(latestUser ? [latestUser] : [])].map(key))
	const groups = groupMessages(
		messages
			.filter(
				(message) =>
					!(
						message.role === "system" &&
						typeof message.content === "string" &&
						message.content.startsWith(RECOVERY_NOTICE_PREFIX)
					),
			)
			.map(removeRecoveryNotice),
		protectedKeys,
	)
	const retained = new Set(groups)
	let reducedMessages = 0
	const reference = options.historyReference
		? ` Retrieve details with ${options.historyReference}.`
		: " Retrieve details with search_previous_chats and read_chat_messages."
	const notice = `${RECOVERY_NOTICE_PREFIX}This request uses recent context; the complete chat remains stored.${reference} Do not invent details from omitted history. Consult saved history before repeating an action or assuming what has already been completed.${RECOVERY_NOTICE_END}`
	const candidate = () => {
		const projected = groups.filter((group) => retained.has(group)).flatMap((group) => group.messages)
		const systemIndex = projected.findIndex((message) => message.role === "system")
		const system = projected[systemIndex]
		// Qwen's chat template accepts one system message at the beginning. Keep
		// recovery guidance inside that message instead of adding a second one.
		if (system?.role === "system") {
			projected[systemIndex] = {
				...system,
				content:
					typeof system.content === "string"
						? `${system.content}\n\n${notice}`
						: [...system.content, { type: "text", text: notice }],
			}
		} else projected.unshift({ role: "system", content: notice })
		return projected
	}
	const fits = () => estimateRequestSafetyTokens(candidate(), options.tools) < limit

	// Old reasoning is unnecessary for the emergency continuation, but remains saved.
	for (const group of groups) {
		group.messages = group.messages.map((message) => {
			if (message.role !== "assistant" || typeof message.content !== "string") return message
			const content = message.content.replace(/<think>[\s\S]*?<\/think>/giu, "").replace(/<think>[\s\S]*$/giu, "")
			if (content === message.content) return message
			reducedMessages++
			return { ...message, content: content || null }
		})
	}

	// Prefer removing whole older turns, including their complete native tool rounds.
	const turns = [...new Set(groups.filter((group) => !group.pinned).map((group) => group.turn))]
	for (const turn of turns) {
		if (fits()) break
		const members = groups.filter((group) => group.turn === turn && !group.pinned)
		if (members.some((group) => group.protected)) continue
		for (const group of members) retained.delete(group)
	}

	// A long active tool loop can exceed the window even with all older turns removed.
	// Keep its users and newest assistant/tool round; discard older rounds atomically.
	const optional = groups.filter((group) => retained.has(group) && !group.pinned && !group.protected)
	for (const group of optional.slice(0, -1)) {
		if (fits()) break
		retained.delete(group)
	}
	if (!fits()) {
		const newest = optional.at(-1)
		if (newest && retained.has(newest)) {
			const executedTools = newest.messages.flatMap((message) =>
				message.role === "assistant"
					? (message.tool_calls?.flatMap((call) => (call.type === "function" ? [call.function.name] : [])) ??
						[])
					: [],
			)
			const text = newest.messages
				.map((message) => {
					if (message.role === "tool")
						return `Tool result: ${typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join("\n")}`
					return typeof message.content === "string" ? message.content : ""
				})
				.join("\n")
			const prefix = executedTools.length
				? `Completed tool round (${executedTools.join(", ")}). Do not repeat these actions to recover omitted output.${reference}\n`
				: `Earlier assistant output is shortened for this request.${reference}\n`
			let characters = text.length
			while (!fits() && characters > 0) {
				characters = Math.floor(characters / 2)
				const half = Math.floor(characters / 2)
				newest.messages = [
					{
						role: "assistant",
						content: `${prefix}${text.slice(0, half)}\n[...stored output omitted...]\n${half ? text.slice(-half) : ""}`,
					},
				]
			}
			reducedMessages += newest.original.length
		}
	}
	const projected = candidate()
	const safetyTokens = estimateRequestSafetyTokens(projected, options.tools)
	if (safetyTokens >= limit) {
		// History eviction cannot fix a request whose essential inputs alone exceed capacity.
		throw new Error(
			"System instructions, tools, and the latest request exceed the available context even without older history",
		)
	}
	return {
		messages: projected,
		safetyTokens,
		omittedMessages: groups
			.filter((group) => !retained.has(group))
			.reduce((sum, group) => sum + group.original.length, 0),
		reducedMessages,
	}
}

function key(message: Message): string {
	return JSON.stringify(message)
}

function removeRecoveryNotice(message: Message): Message {
	if (message.role !== "system") return message
	if (typeof message.content !== "string")
		return {
			...message,
			content: message.content.filter(
				(part) => !(part.text.startsWith(RECOVERY_NOTICE_PREFIX) && part.text.endsWith(RECOVERY_NOTICE_END)),
			),
		}
	const start = message.content.lastIndexOf(`\n\n${RECOVERY_NOTICE_PREFIX}`)
	return start >= 0 && message.content.endsWith(RECOVERY_NOTICE_END)
		? { ...message, content: message.content.slice(0, start) }
		: message
}

function groupMessages(messages: Message[], protectedKeys: Set<string>): MessageGroup[] {
	const groups: MessageGroup[] = []
	let turn = 0
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]
		if (message.role === "user") turn++
		const original = [message]
		if (message.role === "assistant" && message.tool_calls?.length) {
			while (messages[index + 1]?.role === "tool") original.push(messages[++index])
		}
		groups.push({
			messages: [...original],
			original,
			turn,
			pinned: message.role === "system" || message.role === "developer",
			protected: original.some((entry) => protectedKeys.has(key(entry))),
		})
	}
	return groups
}
