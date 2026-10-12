import { sessionGoalStore, type GoalUpdate, type GoalStatus } from "../chat/goals"
import { requiredStringArg, type BuiltinTool, type ToolContext } from "./types"

function text(value: unknown, name: string, limit: number): string {
	const result = requiredStringArg(value, name).trim()
	if (result.length > limit) throw new Error(`${name} exceeds ${limit} characters`)
	return result
}
function ids(value: unknown, name: string): string[] | undefined {
	if (value === undefined) return undefined
	if (
		!Array.isArray(value) ||
		value.length > 100 ||
		value.some((id: unknown) => typeof id !== "string" || !id || id.length > 200)
	)
		throw new Error(`${name} must contain at most 100 job IDs`)
	return value as string[]
}
function session(ctx?: ToolContext): string {
	if (!ctx?.sessionId) throw new Error("Goal tools require a persistent conversation")
	return ctx.sessionId
}
const properties = {
	goal_create: { objective: { type: "string", description: "" }, done_when: { type: "string", description: "" } },
	goal_update: {
		goal_id: { type: "string", description: "" },
		progress: { type: "string", description: "" },
		status: { type: "string", enum: ["active", "waiting", "blocked", "paused", "cancelled"], description: "" },
		wait_for: { type: "string", enum: ["jobs", "user"], description: "" },
		job_ids: { type: "array", items: { type: "string" }, description: "" },
		resolved_job_ids: { type: "array", items: { type: "string" }, description: "" },
	},
	goal_complete: { goal_id: { type: "string", description: "" }, result: { type: "string", description: "" } },
}
function goalTool(name: keyof typeof properties): BuiltinTool {
	return {
		name,
		definition: {
			type: "function",
			function: {
				name,
				description: "",
				parameters: {
					type: "object",
					properties: properties[name],
					additionalProperties: false,
					required:
						name === "goal_create"
							? ["objective", "done_when"]
							: name === "goal_complete"
								? ["goal_id", "result"]
								: ["goal_id"],
				},
			},
		},
		execute: async (args, ctx) => {
			const sessionId = session(ctx)
			const store = sessionGoalStore()
			let goal
			if (name === "goal_create")
				goal = store.create(
					sessionId,
					text(args.objective, "objective", 2000),
					text(args.done_when, "done_when", 2000),
					ctx?.goalCallId,
					ctx?.goalContinuation,
				)
			else if (name === "goal_complete")
				goal = store.complete(sessionId, text(args.goal_id, "goal_id", 200), text(args.result, "result", 4000))
			else {
				const changes: GoalUpdate = {}
				if (args.progress !== undefined) changes.progress = text(args.progress, "progress", 4000)
				if (args.status !== undefined) {
					if (
						typeof args.status !== "string" ||
						!["active", "waiting", "blocked", "paused", "cancelled"].includes(args.status)
					)
						throw new Error("Invalid goal status")
					changes.status = args.status as Exclude<GoalStatus, "completed">
				}
				if (args.wait_for !== undefined) {
					if (args.wait_for !== "jobs" && args.wait_for !== "user")
						throw new Error("wait_for must be jobs or user")
					changes.wait_for = args.wait_for
				}
				if (
					[args.progress, args.status, args.wait_for, args.job_ids, args.resolved_job_ids].every(
						(value) => value === undefined,
					)
				)
					throw new Error("Supply a progress update or state change")
				if (
					(changes.wait_for || args.job_ids !== undefined) &&
					(changes.status ?? store.get(sessionId)?.status) !== "waiting"
				)
					throw new Error("wait_for and job_ids require a waiting goal")
				changes.job_ids = ids(args.job_ids, "job_ids")
				changes.resolved_job_ids = ids(args.resolved_job_ids, "resolved_job_ids")
				if (
					changes.status &&
					["waiting", "blocked", "paused", "cancelled"].includes(changes.status) &&
					!changes.progress
				)
					throw new Error("Describe why the goal is waiting, blocked, paused or cancelled in progress")
				goal = store.update(sessionId, text(args.goal_id, "goal_id", 200), changes)
				if (goal.status === "cancelled") {
					const { getToolJobExecutor } = await import("./jobs/service")
					const executor = getToolJobExecutor()
					for (const job of store.pending(sessionId, goal))
						void executor
							.cancel(job.id)
							.catch((error: unknown) => console.error("Goal job cancellation failed:", error))
				}
			}
			const { startChatMessageQueue } = await import("../chat/message-queue")
			startChatMessageQueue()
			return { ok: true, text: `Goal ${goal.status}: ${goal.objective}`, data: { goal } }
		},
	}
}
export const goalTools: BuiltinTool[] = [goalTool("goal_create"), goalTool("goal_update"), goalTool("goal_complete")]
