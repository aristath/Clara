import { currentUserId } from "../../core/users"
import type { ToolResult } from "../types"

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
