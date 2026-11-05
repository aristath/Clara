import { isInnerProfile, resolveReasoningEffort } from "@clara/shared"
import type { Settings } from "$lib/types/settings"
import { subconciousConnection } from "../integrations/subconcious"
import { createLLMClient } from "../integrations/llm"
import { acquireMcpPool } from "../integrations/mcp-pool"
import { defaultWorkspace, expandPath, expandSettings, resolvePlaybookCwd } from "../core/workspace"
import { listSkills } from "../instructions/skills"
import type { ToolPermissionScope } from "../tools/permissions"
import { getPlaybook } from "./definitions"
import { executeHostCall } from "./execution-actions"
import { driveExecution } from "./execution-driver"
import type { ExecutionEvent, ExecutionTarget, PlaybookExecutionResumeState } from "./execution-types"
export type { ExecutionEvent, ExecutionStep, ExecutionTarget, PlaybookExecutionResumeState } from "./execution-types"
export interface ExecutionOptions {
	toolPermissionScope?: ToolPermissionScope
	playbookStack?: string[]
	agentWorkOwned?: boolean
	ignoreAgentIdle?: boolean
	runId?: string
}
// ── Public entry point ────────────────────────────────────────────────────

export async function* executeExecutionTarget(
	target: ExecutionTarget,
	settings: Settings,
	signal?: AbortSignal,
	initialOutputs?: Record<string, string>,
	reasoningEffort?: string | null,
	resume?: PlaybookExecutionResumeState,
	options: ExecutionOptions = {},
): AsyncGenerator<ExecutionEvent> {
	const resolved = expandSettings(settings)
	const toolPermissionScope: ToolPermissionScope = options.toolPermissionScope
		? { ...options.toolPermissionScope, settings: resolved }
		: { profile: "playbooks", settings: resolved }
	if (isInnerProfile(toolPermissionScope.profile)) {
		const connection = await subconciousConnection()
		Object.assign(resolved, {
			llmBaseUrl: connection.baseUrl,
			llmApiKey: connection.apiKey,
			defaultModel: resolved.innerVoiceModel ?? "subconcious",
		})
	}
	const client = createLLMClient(
		resolved.llmBaseUrl,
		resolved.llmApiKey,
		isInnerProfile(toolPermissionScope.profile) ? "background" : "normal",
	)
	const model = resolved.defaultModel
	const effectiveReasoningEffort =
		reasoningEffort === undefined ? resolveReasoningEffort(resolved, undefined) : reasoningEffort
	const mcpLease = await acquireMcpPool(resolved.mcpServers ?? [], { signal })
	try {
		const mcpHandles = mcpLease.handles()
		const workspace = resolved.workspace || defaultWorkspace()
		const playbookId = target.id
		const playbookCwdResolver = (id: string) =>
			resolvePlaybookCwd(id, id === playbookId ? target.cwd : getPlaybook(id)?.cwd)
		const playbookCwd = playbookCwdResolver(playbookId)
		const skills = await listSkills()
		yield* driveExecution(
			{
				steps: target.steps,
				outputs: initialOutputs ?? {},
				resume: Object.fromEntries(resume?.completedOutputs ?? []),
				interrupted: [...(resume?.interruptedSteps ?? [])],
				statePath: target.statePath
					? expandPath(target.statePath, { workspace, playbookId, playbookCwd, playbookCwdResolver })
					: undefined,
				runId: options.runId,
				cwd: playbookCwd,
			},
			signal,
			(call, step, control) =>
				executeHostCall(
					{
						settings: resolved,
						playbookStack: options.playbookStack ?? [target.id],
						client,
						model,
						mcpHandles,
						workspace,
						playbookId,
						playbookCwd,
						playbookCwdResolver,
						playbookDir: target.playbookDir,
						runId: options.runId,
						reasoningEffort: effectiveReasoningEffort,
						toolPermissionScope,
						resume,
						agentWorkOwned: options.agentWorkOwned === true,
						ignoreAgentIdle:
							options.ignoreAgentIdle === true || isInnerProfile(toolPermissionScope.profile),
						skills,
					},
					call,
					step,
					control,
				),
		)
	} finally {
		await mcpLease.release()
	}
}
