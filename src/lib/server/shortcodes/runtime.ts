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
import type { ShortcodeInvocation } from "./parser"
import { isShortcodeAllowed } from "@clara/shared"
import { shortcodeCall, shortcodeRequest, isShortcodeRecoverable } from "./engine.ts"

export interface ShortcodeExecution {
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	continue: boolean
	/** Result identity for avoiding repeated automatic delivery, not another model parameter. */
	continuationKey?: string
}

/** Native planning carries the ordinary call, with structured target arguments. */
export type ShortcodePlan = ToolCallPart & {
	args: Record<string, unknown>
	shortcode: NonNullable<ToolCallPart["shortcode"]>
}

/** Uses the ordinary dispatcher, but reports the action Clara actually authored. */
export async function executeShortcode(
	invocation: ShortcodeInvocation,
	input: Omit<ExecuteToolCallsInput, "toolCalls" | "onParts"> & { generationAttempt?: number; plan?: ShortcodePlan },
): Promise<ShortcodeExecution> {
	let call = input.plan
	if (!call) {
		const args = [
			invocation,
			{ id: input.run.id, assistantMessageId: input.run.assistantMessageId },
			input.requestIndex,
			input.generationAttempt,
		]
		try {
			call = shortcodeCall<ShortcodePlan>("plan-action", args)
		} catch (error) {
			if (!isShortcodeRecoverable(error)) throw error
			call = await shortcodeRequest<ShortcodePlan>({ op: "plan-action", args })
		}
	}
	const { id, shortcode } = call
	const target = { name: call.name, args: call.args }

	const report = async (
		result: ToolResultPart,
		details = result.result,
		images: OpenAI.Chat.ChatCompletionMessageParam[] = [],
	): Promise<ShortcodeExecution> => {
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
			...(await shortcodeRequest<Pick<ShortcodeExecution, "continue" | "continuationKey">>({
				op: "complete-action",
				args: [target, receipt.status, result.result, !!call.shortcode?.continue_on_result],
			})),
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
