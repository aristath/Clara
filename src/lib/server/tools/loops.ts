import { randomUUID } from "node:crypto"
import { currentUserId } from "../core/users"
import { defaultWorkspace } from "../core/workspace"
import { getToolJobStore } from "./jobs/runtime-store"
import { dispatchToolJob, toolJobStatus } from "./jobs/service"
import { builtinToolDefinition } from "./native-registry.ts"
import { projectToolResult } from "./result-context"
import { optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"
import { parseWorkflow } from "./workflows/spec"
import { WorkflowStore } from "./workflows/store"
function loopTool(name: "foreach" | "repeat"): BuiltinTool {
	return {
		name,
		get definition() {
			return builtinToolDefinition(name)
		},
		execute: async (args, ctx) => {
			parseWorkflow(name, args)
			return dispatchToolJob({
				name,
				args,
				callId: randomUUID(),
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
	{
		name: "foreach",
		get definition() {
			return builtinToolDefinition("foreach")
		},
		execute: foreach.execute,
	},
	{
		name: "repeat",
		get definition() {
			return builtinToolDefinition("repeat")
		},
		execute: repeat.execute,
	},
]
loopTools.push({
	name: "loop_results",
	get definition() {
		return builtinToolDefinition("loop_results")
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
