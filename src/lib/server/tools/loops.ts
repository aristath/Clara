import { randomUUID } from "node:crypto"
import { currentUserId } from "../core/users"
import { defaultWorkspace } from "../core/workspace"
import { requiredStringArg, optionalFiniteNumberArg, type BuiltinTool } from "./types"
import { dispatchToolJob, toolJobStatus } from "./jobs/service"
import { parseWorkflow } from "./workflows/spec"
import { WorkflowStore } from "./workflows/store"
import { getToolJobStore } from "./jobs/runtime-store"
import { projectToolResult } from "./result-context"

const body = {
	type: "object",
	description: "",
	properties: {
		tool: { type: "string", description: "Tool name for a direct call. Omit when using prompt." },
		args: {
			type: "object",
			description:
				'Arguments template. {"$loop":"item"} inserts the current item with its original JSON type; item.field, index and previous.data.field are also supported.',
		},
		prompt: {
			type: "string",
			description: "Task for a tool-capable agent. Optional placeholders: {{item}}, {{index}}, {{previous}}.",
		},
		agent: { type: "string", description: "Optional configured agent name." },
		reasoning_effort: {
			type: "string",
			description:
				"Optional worker reasoning level for a prompt body. Defaults to the lowest configured level. Choose from the model-supported reasoning levels in Settings.",
		},
		system_prompt: { type: "string", description: "Optional additional worker instructions." },
	},
	allOf: [
		{
			oneOf: [
				{ required: ["tool"], not: { required: ["prompt"] } },
				{ required: ["prompt"], not: { required: ["tool"] } },
			],
		},
	],
	additionalProperties: false,
}
function loopTool(name: "foreach" | "repeat"): BuiltinTool {
	return {
		name,
		definition: {
			type: "function",
			function: {
				name,
				description: "",
				parameters: {
					type: "object",
					properties: {
						body,
						on_error: { type: "string", enum: ["stop", "continue"], description: "" },
						...(name === "foreach"
							? {
									items: { type: "array", items: {}, description: "" },
									concurrency: {
										type: "integer",
										minimum: 1,
										maximum: 64,
										default: 1,
										description: "",
									},
								}
							: {
									count: { type: "integer", minimum: 1, description: "" },
									until: {
										type: "object",
										properties: { path: { type: "string" }, equals: {} },
										required: ["path", "equals"],
										additionalProperties: false,
										description: "",
									},
									max_iterations: { type: "integer", minimum: 1, description: "" },
									interval_seconds: { type: "number", minimum: 0, description: "" },
								}),
					},
					required: name === "foreach" ? ["body", "items"] : ["body"],
					...(name === "repeat"
						? {
								allOf: [
									{
										oneOf: [
											{ required: ["count"], not: { required: ["until"] } },
											{ required: ["until", "max_iterations"], not: { required: ["count"] } },
										],
									},
								],
							}
						: {}),
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			parseWorkflow(name, args)
			return dispatchToolJob({
				name,
				args,
				callId: randomUUID(),
				mode: "wait",
				owner: {
					userId: currentUserId(),
					profile: ctx?.profile,
					sessionId: ctx?.sessionId,
					parentJobId: ctx?.parentJobId,
					parentIteration: ctx?.parentIteration,
					runId: randomUUID(),
					workspace: defaultWorkspace(),
				},
				resources: [],
				dependencies: [],
				signal: ctx?.signal,
			})
		},
	}
}
const foreach = loopTool("foreach")
const repeat = loopTool("repeat")
export const loopTools: BuiltinTool[] = [
	{ name: "foreach", definition: foreach.definition, execute: foreach.execute },
	{ name: "repeat", definition: repeat.definition, execute: repeat.execute },
]
loopTools.push({
	name: "loop_results",
	definition: {
		type: "function",
		function: {
			name: "loop_results",
			description: "",
			parameters: {
				type: "object",
				properties: {
					job_id: { type: "string", description: "" },
					offset: { type: "integer", minimum: 0, description: "" },
					limit: { type: "integer", minimum: 1, maximum: 100, description: "" },
				},
				required: ["job_id"],
				additionalProperties: false,
			},
		},
	},
	execute: (args, ctx) => {
		const job = toolJobStatus(requiredStringArg(args.job_id, "job_id"))
		if (job.name !== "foreach" && job.name !== "repeat") throw new Error("job_id must identify a loop")
		const offset = optionalFiniteNumberArg(args.offset, "offset") ?? 0
		const limit = optionalFiniteNumberArg(args.limit, "limit") ?? 20
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
			throw new Error("Invalid result page")
		const store = new WorkflowStore(getToolJobStore())
		const total = store.count(job.id)
		const rows = (
			ctx?.modelFacing ? store.contextPage(job.id, offset, limit) : store.list(job.id, offset, limit)
		).map((row) => ({
			...row,
			result_id: `loop:${job.id}:${row.index}:result`,
			result:
				row.result && ctx?.modelFacing
					? projectToolResult(row.result, `loop:${job.id}:${row.index}:result`, 1_024)
					: row.result,
		}))
		// A page has one aggregate budget, independent of iteration count or payload size.
		while (ctx?.modelFacing && rows.length > 1 && Buffer.byteLength(JSON.stringify(rows)) > 6_000) rows.pop()
		return {
			ok: true,
			text: "Stored loop iterations.",
			data: {
				job_id: job.id,
				status: job.status,
				total,
				offset,
				iterations: rows,
				next_offset: offset + rows.length < total ? offset + rows.length : null,
			},
		}
	},
})
