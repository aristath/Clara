import { workflowCall, workflowErrors } from "./engine.ts"

export type WorkflowBody =
	| { tool: string; args: Record<string, unknown> }
	| { prompt: string; agent?: string; system_prompt?: string; reasoning_effort?: string }
export interface WorkflowSpec {
	kind: "agent" | "foreach" | "repeat" | "magi"
	body: WorkflowBody
	items: unknown[]
	limit: number
	concurrency: number
	onError: "stop" | "continue"
	intervalMs: number
	until?: { path: string; equals: unknown }
}
export const workflowNames = new Set(["spawn_clara_agent", "consult_magi", "foreach", "repeat"])
export function isCoordinatorTool(name: string): boolean {
	return workflowNames.has(name) || ["propose_identity_edit", "tool_job_wait", "tool_job_cancel"].includes(name)
}
export function parseWorkflow(name: string, args: Record<string, unknown>): WorkflowSpec {
	return workflowCall("parse", { name, args, errors: workflowErrors() })
}
