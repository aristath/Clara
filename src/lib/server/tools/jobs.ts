import { type BuiltinTool, requiredStringArg, optionalFiniteNumberArg } from "./types"
import { toolJobStatus, waitForToolJob, cancelToolJob } from "./jobs/service"
import { projectToolResult, jobResultId } from "./result-context"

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
			return {
				...(ctx?.modelFacing
					? projectToolResult(result, jobResultId(requiredStringArg(args.job_id, "job_id")), 6_000)
					: result),
				resultId: jobResultId(String(args.job_id)),
				resultUpdatedAt: result.resultUpdatedAt,
			}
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
					result_id: jobResultId(job.id),
					result:
						job.result && ctx?.modelFacing
							? projectToolResult(job.result, jobResultId(job.id), 6_000)
							: job.result,
				},
			}
		},
	},
]
