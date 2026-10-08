import { type BuiltinTool, requiredStringArg, optionalFiniteNumberArg } from "./types"
import { toolJobStatus, waitForToolJob, cancelToolJob } from "./jobs/service"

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
		execute: (args) => {
			const job = toolJobStatus(requiredStringArg(args.job_id, "job_id"))
			return {
				ok: true,
				text: `Tool job is ${job.status}.`,
				data: { job_id: job.id, name: job.name, status: job.status, result: job.result },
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
		execute: (args, ctx) => {
			const seconds = optionalFiniteNumberArg(args.timeout_seconds, "timeout_seconds")
			if (seconds !== undefined && seconds < 0) throw new Error("timeout_seconds must be nonnegative")
			return waitForToolJob(
				requiredStringArg(args.job_id, "job_id"),
				ctx?.signal,
				seconds === undefined ? undefined : seconds * 1000,
			)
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
		execute: async (args) => {
			const job = await cancelToolJob(requiredStringArg(args.job_id, "job_id"))
			return {
				ok: true,
				text: `Tool job is ${job.status}. Cancellation does not undo completed external actions.`,
				data: { job_id: job.id, status: job.status, result: job.result },
			}
		},
	},
]
