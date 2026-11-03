import { getToolJobStore } from "../jobs/runtime-store"
import { chatStore } from "../../chat/file-store"
import { currentUserId } from "../../core/users"
import { startChatMessageQueue } from "../../chat/message-queue"
import { getChatRun, abortChatRun } from "../../chat/run-state"
import { WorkflowCoordinator } from "./coordinator"
import { type ToolJob, type ToolJobStore } from "../jobs/store"
import { type ToolResult } from "../types"

export function workflowCoordinator(store: ToolJobStore): WorkflowCoordinator {
	return new WorkflowCoordinator(store, (changed) => {
		if (changed) chatStore().notifyNativeSessionChange()
		startChatMessageQueue()
	})
}
export async function cancelWorkflow(job: ToolJob): Promise<void> {
	const plan = getToolJobStore().files.request<{ sessions: string[]; children: string[] }>("workflowCancel", job.id)
	for (const id of plan.sessions) {
		const active = getChatRun(null, id)
		if (active) abortChatRun(active)
	}
	const { getToolJobExecutor } = await import("../jobs/service")
	const executor = getToolJobExecutor()
	await Promise.allSettled(plan.children.map((id) => executor.cancel(id)))
}
export const runAgentJob = (prompt: string, options: import("../types").AgentRunOpts = {}) =>
	runWorkerJob("spawn_agent", prompt, options)
export const runClaraAgentJob = (prompt: string, options: import("../types").AgentRunOpts = {}) =>
	runWorkerJob("spawn_clara_agent", prompt, options)
export const runMagiJob = (prompt: string, options: import("../types").AgentRunOpts = {}) =>
	runWorkerJob("consult_magi", prompt, options)

async function runWorkerJob(name: string, prompt: string, options: import("../types").AgentRunOpts): Promise<string> {
	const { dispatchToolJob } = await import("../jobs/service")
	const { randomUUID } = await import("node:crypto")
	const { defaultWorkspace } = await import("../../core/workspace")
	const result: ToolResult = await dispatchToolJob({
		name,
		args: {
			prompt,
			...(options.agent && name !== "consult_magi" ? { agent: options.agent } : {}),
			...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
			...(options.systemPrompt && name === "spawn_clara_agent" ? { system_prompt: options.systemPrompt } : {}),
		},
		callId: randomUUID(),
		owner: {
			userId: currentUserId(),
			runId: randomUUID(),
			parentJobId: options.parentJobId,
			parentIteration: options.parentIteration,
			sessionId: options.parentSessionId,
			profile: options.profile,
			workspace: options.workspace ?? defaultWorkspace(),
		},
		resources: [],
		dependencies: [],
		signal: options.signal,
	})
	if (!result.ok) throw new Error(result.text)
	return result.text
}
