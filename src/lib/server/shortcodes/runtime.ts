import { createHash } from "node:crypto"
import type OpenAI from "openai"
import {
	inlineActionData,
	runtimeData,
	shortcodeReceipt,
	shortcodeReceiptText,
	type ToolCallPart,
	type ToolResultPart,
} from "@clara/shared"
import { emitRunParts } from "../chat/run-state"
import { executeToolCalls, type ExecuteToolCallsInput } from "../chat/tool-execution"
import { targetInvocation } from "./recipes"
import type { ShortcodeInvocation } from "./parser"
import { isShortcodeAllowed } from "@clara/shared"
import { actionNeedsResult, continueAfterResult } from "./continuation"

export interface ShortcodeExecution {
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	continue: boolean
	/** Result identity for avoiding repeated automatic delivery, not another model parameter. */
	continuationKey?: string
}

function outcomeContent(text: string): unknown {
	const offset = text.lastIndexOf("\n[data]\n")
	if (offset < 0) return text
	const meaningful = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(meaningful)
		if (value && typeof value === "object")
			return Object.fromEntries(
				Object.entries(value)
					.filter(
						([key]) => !["replayed", "createdAt", "created_at", "updatedAt", "updated_at"].includes(key),
					)
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([key, value]) => [key, meaningful(value)]),
			)
		return value
	}
	try {
		return [text.slice(0, offset), meaningful(JSON.parse(text.slice(offset + 8)))]
	} catch {
		return text
	}
}

/** Uses the ordinary dispatcher, but reports the action Clara actually authored. */
export async function executeShortcode(
	invocation: ShortcodeInvocation,
	input: Omit<ExecuteToolCallsInput, "toolCalls" | "onParts"> & { generationAttempt?: number },
): Promise<ShortcodeExecution> {
	const id = `sc_${createHash("sha256")
		.update(
			`${input.run.id}:${input.run.assistantMessageId}:${input.requestIndex}:${invocation.offset}${input.generationAttempt ? `:retry:${input.generationAttempt}` : ""}`,
		)
		.digest("hex")
		.slice(0, 32)}`
	const target = targetInvocation(invocation.recipe, invocation.props, invocation.content)
	const shortcode = {
		name: invocation.recipe.name,
		revision: invocation.revision,
		raw: invocation.raw,
		visible: invocation.recipe.show_content && !invocation.props[invocation.recipe.hide_content_prop ?? ""],
		notes: invocation.notes,
		...(actionNeedsResult(invocation.recipe.tool_call, invocation.recipe.continue_on_result)
			? { continue_on_result: true }
			: {}),
	}
	const call: ToolCallPart = { type: "tool_call", id, name: target.name, args: target.args, shortcode }
	const report = (
		result: ToolResultPart,
		details = result.result,
		images: OpenAI.Chat.ChatCompletionMessageParam[] = [],
	): ShortcodeExecution => {
		const receipt = shortcodeReceipt(result, [call, result])!
		return {
			messages: [
				{
					role: "system",
					name: "clara_runtime",
					content: runtimeData(JSON.parse(inlineActionData(call, [call]))),
				},
				{
					role: "system",
					name: "shortcode_receipt",
					content: shortcodeReceiptText({ ...result, shortcode: receipt }, [call], details),
				},
				...images,
			],
			continue: continueAfterResult(receipt.status, !!call.shortcode?.continue_on_result),
			continuationKey: createHash("sha256")
				.update(JSON.stringify([target.name, target.args, receipt.status, outcomeContent(result.result)]))
				.digest("hex"),
		}
	}
	const previous = input.run.streamEvents.find((event) => event.type === "tool_call" && event.id === id)
	if (previous?.type === "tool_call") {
		const receipt = input.run.streamEvents.findLast((event) => event.type === "tool_result" && event.id === id)
		return report(
			receipt?.type === "tool_result"
				? receipt
				: {
						type: "tool_result",
						id,
						name: target.name,
						result: "Inspect the original receipt/job before repeating this action.",
						shortcode: { name: shortcode.name, callId: id, status: "unknown" },
					},
		)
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
	const scope = input.toolExposure.permissionScope
	const forbidden = scope && !isShortcodeAllowed(scope.settings, scope.profile, invocation.recipe.name)
	if (invocation.error || forbidden) {
		const result: ToolResultPart = {
			type: "tool_result",
			id,
			name: target.name,
			result: invocation.error ?? "This inline element is unavailable in this session.",
			isError: true,
			shortcode: { name: shortcode.name, callId: id, status: "failed" },
		}
		emit([call, result])
		return report(result)
	}
	let observation: ToolResultPart | undefined
	const results = await executeToolCalls({
		...input,
		inlineAction: true,
		toolCalls: [
			{ index: 0, id, type: "function", function: { name: target.name, arguments: JSON.stringify(target.args) } },
		],
		onParts: (parts) =>
			emit(
				parts.map((part) => {
					if (part.type === "tool_call") return { ...part, shortcode }
					if (part.type === "tool_result") {
						observation = { ...part, shortcode: shortcodeReceipt(part, [call, part]) }
						return observation
					}
					return part
				}),
			),
	})
	const result = observation ?? {
		type: "tool_result" as const,
		id,
		name: target.name,
		result: "Outcome unavailable; inspect the original job before repeating.",
		shortcode: { name: shortcode.name, callId: id, status: "unknown" as const },
	}
	const wire = results.find((message) => message.role === "tool")
	return report(
		result,
		typeof wire?.content === "string" ? wire.content : result.result,
		results.filter((message) => message.role !== "tool"),
	)
}
