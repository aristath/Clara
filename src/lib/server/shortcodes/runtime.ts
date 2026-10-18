import { createHash } from "node:crypto"
import type OpenAI from "openai"
import { emitRunParts } from "../chat/run-state"
import { executeToolCalls, type ExecuteToolCallsInput } from "../chat/tool-execution"
import { targetInvocation } from "./recipes"
import type { ShortcodeInvocation } from "./parser"

/** Uses the ordinary tool-call lifecycle; no second execution queue or retry policy. */
export async function executeShortcode(
	invocation: ShortcodeInvocation,
	input: Omit<ExecuteToolCallsInput, "toolCalls" | "onParts">,
): Promise<OpenAI.Chat.ChatCompletionMessageParam[]> {
	const id = `sc_${createHash("sha256").update(`${input.run.id}:${input.run.assistantMessageId}:${input.requestIndex}:${invocation.offset}`).digest("hex").slice(0, 32)}`
	const target = targetInvocation(invocation.recipe, invocation.props, invocation.content)
	const previous = input.run.streamEvents.find((event) => event.type === "tool_call" && event.id === id)
	if (previous?.type === "tool_call") {
		const receipt = input.run.streamEvents.findLast((event) => event.type === "tool_result" && event.id === id)
		return [
			{
				role: "assistant",
				content: previous.shortcode?.raw ?? null,
				tool_calls: [
					{
						id,
						type: "function",
						function: {
							name: previous.name,
							arguments:
								typeof previous.args === "string" ? previous.args : JSON.stringify(previous.args),
						},
					},
				],
			},
			{
				role: "tool",
				tool_call_id: id,
				content:
					receipt?.type === "tool_result"
						? receipt.result
						: "This invocation is already recorded. Its outcome is not available here; inspect the original receipt/job before repeating it.",
			},
		]
	}
	const shortcode = {
		name: invocation.recipe.name,
		revision: invocation.revision,
		raw: invocation.raw,
		notes: invocation.notes,
	}
	const emit = (parts: Parameters<typeof emitRunParts>[1]) =>
		emitRunParts(
			input.run,
			parts.filter(
				(part) =>
					!input.run.streamEvents.some(
						(event) =>
							event.type === part.type &&
							(("id" in part && "id" in event && part.id === event.id) ||
								("assetId" in part && "assetId" in event && part.assetId === event.assetId)),
					),
			),
		)
	const call = { type: "tool_call" as const, id, name: target.name, args: target.args, shortcode }
	if (invocation.error) {
		const result = {
			type: "tool_result" as const,
			id,
			name: target.name,
			result: `Shortcode ${invocation.recipe.name} failed: ${invocation.error}`,
			isError: true,
		}
		emit([call, result])
		return [
			{
				role: "assistant",
				content: invocation.raw,
				tool_calls: [
					{ id, type: "function", function: { name: target.name, arguments: JSON.stringify(target.args) } },
				],
			},
			{ role: "tool", tool_call_id: id, content: result.result },
		]
	}
	const results = await executeToolCalls({
		...input,
		toolCalls: [
			{ index: 0, id, type: "function", function: { name: target.name, arguments: JSON.stringify(target.args) } },
		],
		onParts: (parts) => emit(parts.map((part) => (part.type === "tool_call" ? { ...part, shortcode } : part))),
	})
	return [
		{
			role: "assistant",
			content: invocation.notes.length
				? `${invocation.raw}\nShortcode recovery: ${invocation.notes.join("; ")}`
				: invocation.raw,
			tool_calls: [
				{ id, type: "function", function: { name: target.name, arguments: JSON.stringify(target.args) } },
			],
		},
		...results,
	]
}
