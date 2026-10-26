import {
	type BuiltinTool,
	type ToolContext,
	type ToolResult,
	requiredStringArg,
	optionalFiniteNumberArg,
} from "./types"
import { toolJobStatus, waitForToolJob, cancelToolJob } from "./jobs/service"
import { materializeToolResult } from "../chat/tool-result-files"
import { projectToolResult, jobResultId } from "./result-context"

function completedOutput(result: ToolResult, ctx: ToolContext | undefined, id: string): ToolResult {
	if (!ctx?.modelFacing) return result
	const saved = materializeToolResult({
		sessionId: ctx.sessionId,
		messageId: ctx.messageId,
		toolCallId: ctx.invocationId ?? id,
		result: JSON.stringify(result),
		maxContextBytes: 6000,
	})
	if (saved.file)
		return {
			...projectToolResult(result, saved.file.id, 6000),
			resultId: saved.file.id,
			attachments: result.attachments,
			artifacts: result.artifacts,
		}
	return Buffer.byteLength(JSON.stringify(result)) <= 6000
		? result
		: { ok: result.ok, text: saved.contextResult, attachments: result.attachments, artifacts: result.artifacts }
}
export const toolJobTools: BuiltinTool[] = [
	{
		name: "tool_job_status",
		definition: {
			type: "function",
			function: {
				name: "tool_job_status",
				description: "",
				parameters: {
					type: "object",
					properties: { job_id: { type: "string", description: "" } },
					required: ["job_id"],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => {
			const job = toolJobStatus(requiredStringArg(args.job_id, "job_id"))
			return {
				ok: true,
				text: `Tool job is ${job.status}.`,
				data: {
					job_id: job.id,
					name: job.name,
					status: job.status,
					result_id: jobResultId(job.id),
					record_id: `job:${job.id}:record`,
					arguments_id: `job:${job.id}:arguments`,
					result:
						job.result && ctx?.modelFacing
							? projectToolResult(job.result, jobResultId(job.id), 6_000)
							: job.result,
				},
			}
		},
	},
	{
		name: "tool_job_wait",
		definition: {
			type: "function",
			function: {
				name: "tool_job_wait",
				description: "",
				parameters: {
					type: "object",
					properties: {
						job_id: { type: "string", description: "" },
						timeout_seconds: { type: "number", minimum: 0, description: "" },
					},
					required: ["job_id"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const seconds = optionalFiniteNumberArg(args.timeout_seconds, "timeout_seconds")
			if (seconds !== undefined && seconds < 0) throw new Error("timeout_seconds must be nonnegative")
			const result = await waitForToolJob(
				requiredStringArg(args.job_id, "job_id"),
				ctx?.signal,
				seconds === undefined ? undefined : seconds * 1000,
			)
			return completedOutput(result, ctx, String(args.job_id))
		},
	},
	{
		name: "tool_job_cancel",
		definition: {
			type: "function",
			function: {
				name: "tool_job_cancel",
				description: "",
				parameters: {
					type: "object",
					properties: { job_id: { type: "string", description: "" } },
					required: ["job_id"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const job = await cancelToolJob(requiredStringArg(args.job_id, "job_id"))
			return {
				ok: true,
				text: `Tool job is ${job.status}. Cancellation does not undo completed external actions.`,
				data: {
					job_id: job.id,
					status: job.status,
					result: job.result ? completedOutput(job.result, ctx, job.id) : null,
				},
			}
		},
	},
]
