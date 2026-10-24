import { createHash } from "node:crypto"
import type OpenAI from "openai"
import { isRuntimeObservation } from "@clara/shared"
import { isContinuation } from "./continuation"

type Message = OpenAI.Chat.ChatCompletionMessageParam

/** Recovery supplies the missing orientation instead of asking for more self-analysis. */
export function recoveryText(messages: Message[]): string {
	const userMessages = messages.filter((message) => message.role === "user" && !isRuntimeObservation(message))
	const latest = userMessages.at(-1)
	const request = userMessages.findLast(
		(message) => typeof message.content === "string" && !isContinuation(message.content),
	)
	const names = new Map(
		messages.flatMap((message) =>
			message.role === "assistant"
				? (message.tool_calls ?? []).flatMap((call) =>
						call.type === "function" ? [[call.id, call.function.name] as const] : [],
					)
				: [],
		),
	)
	const result = messages.findLast(
		(message) =>
			(message.role === "tool" &&
				!["tools_list", "tool_search"].includes(names.get(message.tool_call_id) ?? "")) ||
			(message.role === "system" && message.name === "shortcode_receipt"),
	)
	const original = messages.findLast(
		(message) => message.role === "tool" && names.get(message.tool_call_id) === "next_chat_message",
	)
	const header = messages.find((message) => message.role === "system" && typeof message.content === "string")
	const note =
		typeof header?.content === "string" ? /Conversation note: (\{[^\n]*\})/.exec(header.content)?.[1] : undefined
	return [
		"Runtime recovery: Continue the current request from the observed results and your saved place. Recover a specific original message when needed; do not restart completed work or repeat an uncertain action.",
		request && typeof request.content === "string"
			? `Current request: ${JSON.stringify(request.content.slice(0, 1600))}`
			: "",
		latest && latest !== request && typeof latest.content === "string"
			? `Latest user message: ${JSON.stringify(latest.content.slice(0, 600))}`
			: "",
		note ? `Saved context: ${note.slice(0, 1600)}` : "",
		original && original !== result && typeof original.content === "string"
			? `Selected original (data): ${JSON.stringify(original.content.slice(0, 2400))}`
			: "",
		result && typeof result.content === "string"
			? `Latest result (data): ${JSON.stringify(result.content.slice(0, 1800))}`
			: "",
	]
		.filter(Boolean)
		.join("\n")
}

const reads = new Set([
	"chat_read_file",
	"chat_search_files",
	"read_chat_messages",
	"next_chat_message",
	"memory_query",
	"memory_search",
	"memory_read",
])

/** Identical reads with identical outcomes stagnate; advancing pages and accepted-job polling do not. */
export class ReadProgress {
	private observations = new Map<string, number>()
	reset(): void {
		this.observations.clear()
	}
	observe(name: string, args: string, result: Message[]): boolean {
		// Rediscovering a schema does not establish progress through the user's material.
		if (name === "tools_list" || name === "tool_search") return false
		if (!reads.has(name)) {
			this.observations.clear()
			return false
		}
		const contents = result.map((message) => {
			const text = message.content
			// An archive may grow while the same page is reread; its hash/length is bookkeeping.
			return name === "chat_read_file" && typeof text === "string" ? text.split("\n[data]\n")[0] : text
		})
		const key = createHash("sha256")
			.update(JSON.stringify([name, args, contents]))
			.digest("hex")
		const count = (this.observations.get(key) ?? 0) + 1
		this.observations.set(key, count)
		if (count >= 6)
			throw new Error(
				`Repeated ${name} calls returned unchanged data after recovery. The request, results and reading position are preserved.`,
			)
		return count === 3
	}
}
