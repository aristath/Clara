import { join } from "node:path"
import { currentUserId } from "../core/users"
import { isInnerProfile } from "@clara/shared"
import type { Settings } from "$lib/types/settings"
import type { ModelClient } from "../llm/native-request"
import type { MCPClientHandle } from "../integrations/mcp"
import { beginAgentWork, beginAgentWorkWhenIdle, isAgentBusy } from "../core/agent-busy"
import { expandPath } from "../core/workspace"
import type { Skill } from "../instructions/skills"
import { assertToolAllowed, type ToolPermissionScope } from "../tools/permissions"
import { createAgentToolContext } from "./agent-tool-context"
import { callBuiltinTool } from "../tools/registry"
import { toolResultToText } from "../tools/types"
import { DurableRunState } from "./durable-run-state"
import { getPlaybook } from "./definitions"
import { llmString } from "../llm/strings"
import { yieldTokens } from "./llm-tokens"
import { substitute } from "./substitute"
import { interpretationCall } from "./interpretation-engine"
import {
	assertShellStepSucceeded,
	prepareShellStep,
	runPreparedShellStep,
	shellResultText,
	shellStartText,
} from "./shell-step"
import { prepareToolStep, runPreparedToolStep, toolResultText, toolStartText } from "./tool-step"
import type { StepControl } from "./step-control"
import type { ExecutionEvent, ExecutionStep, PlaybookExecutionResumeState } from "./execution-types"
import type { ExecutionCall } from "./execution-driver"

export interface ExecutionRuntime {
	settings: Settings
	playbookStack: string[]
	client: ModelClient
	model: string
	mcpHandles: MCPClientHandle[]
	workspace: string
	playbookId: string
	playbookCwd: string
	playbookCwdResolver: (id: string) => string
	playbookDir?: string
	runId?: string
	invocationRunId: string
	reasoningEffort?: string | null
	toolPermissionScope: ToolPermissionScope
	resume?: PlaybookExecutionResumeState
	agentWorkOwned: boolean
	ignoreAgentIdle: boolean
	skills: Skill[]
}

// These are calls to existing Core capabilities. Go decides which call is next,
// owns the returned output and emits its durable completion event.
export async function* executeHostCall(
	runtime: ExecutionRuntime,
	call: ExecutionCall,
	step: ExecutionStep,
	control: StepControl,
): AsyncGenerator<ExecutionEvent, string> {
	call.dispatched = false
	const {
		workspace,
		playbookId,
		playbookCwd,
		playbookCwdResolver,
		client,
		model,
		mcpHandles,
		toolPermissionScope,
		reasoningEffort,
		runId,
	} = runtime
	const signal = control.signal
	const outputs = new Map(Object.entries(call.input.outputs ?? {}))
	const items = call.input.items ?? []
	const toolContext = createAgentToolContext({
		reasoningSettings: runtime.settings,
		client,
		model,
		mcpHandles,
		playbookId,
		playbookRunId: runId,
		playbookCwd,
		reasoningEffort,
		toolPermissionScope,
		skills: runtime.skills,
		signal,
	})
	toolContext.invocation = {
		callId: `${call.path}/${step.id}`,
		owner: {
			userId: currentUserId(),
			runId: runtime.invocationRunId,
			playbookRunId: runId,
			profile: toolPermissionScope.profile,
			sessionId: toolPermissionScope.sessionId,
			workspace,
		},
	}
	toolContext.publications = call.publications
	toolContext.permissionScope = toolPermissionScope
	const consume = async function* (
		create: () => AsyncGenerator<ExecutionEvent, string>,
	): AsyncGenerator<ExecutionEvent, string> {
		if (!runtime.agentWorkOwned && !runtime.ignoreAgentIdle && isAgentBusy())
			yield { type: "node:waiting", id: step.id, label: step.label, reason: "agent_idle" }
		const release = runtime.agentWorkOwned
			? () => undefined
			: await control.suspend(
					runtime.ignoreAgentIdle
						? Promise.resolve(
								beginAgentWork(
									isInnerProfile(toolPermissionScope.profile) ? "inner" : "playbook",
									call.path ? `${call.path}/${step.id}` : step.id,
								),
							)
						: beginAgentWorkWhenIdle("playbook", call.path ? `${call.path}/${step.id}` : step.id, {
								signal,
							}),
				)
		call.dispatched = true
		const gen = create()
		try {
			let result = await control.wait(gen.next())
			while (!result.done) {
				yield result.value
				result = await control.wait(gen.next())
			}
			return result.value
		} finally {
			try {
				await gen.return("")
			} finally {
				release()
			}
		}
	}
	const prompt = (content: string) =>
		consume(() =>
			yieldTokens(step.id, client, model, content, mcpHandles, {
				signal,
				toolCtx: toolContext,
				toolPermissionScope,
				workspace,
				playbookId,
				playbookCwd,
				playbookCwdResolver,
				reasoningEffort,
			}),
		)
	if (call.operation === "condition") {
		const question = call.input.question ?? "",
			context = call.input.context ?? ""
		return yield* prompt(
			context
				? llmString("playbooks.condition_prompt_with_context", { context, question })
				: llmString("playbooks.condition_prompt", { question }),
		)
	}
	if (call.operation === "loop-source")
		return interpretationCall("read-text", [
			expandPath(call.input.path ?? "", { workspace, playbookId, playbookCwd, playbookCwdResolver }),
		])
	switch (step.type) {
		case "prompt":
			return yield* prompt(substitute(step.config.prompt, outputs, items))
		case "shell": {
			assertToolAllowed(toolPermissionScope, "run_shell")
			const prepared = prepareShellStep(
				step,
				outputs,
				items,
				workspace,
				playbookId,
				playbookCwd,
				playbookCwdResolver,
			)
			yield { type: "node:token", id: step.id, text: shellStartText(prepared) }
			const running = runPreparedShellStep(prepared, signal, () => {
				assertToolAllowed(toolPermissionScope, "run_shell")
				call.dispatched = true
			})
			const result = await control.wait(running).catch(async (error) => {
				await running.catch(() => undefined)
				throw error
			})
			yield { type: "node:token", id: step.id, text: shellResultText(result.output) }
			assertShellStepSucceeded(result)
			return result.output
		}
		case "tool": {
			const prepared = prepareToolStep(
				step,
				outputs,
				items,
				workspace,
				playbookId,
				playbookCwd,
				playbookCwdResolver,
			)
			yield { type: "node:token", id: step.id, text: toolStartText(prepared) }
			call.dispatched = true
			const output = await control.wait(
				runPreparedToolStep(
					prepared,
					mcpHandles,
					{ ...toolContext, invocationId: `${runId}:${call.path}:${step.id}` },
					toolPermissionScope,
				),
			)
			yield { type: "node:token", id: step.id, text: toolResultText(prepared, output) }
			return output
		}
		case "magi": {
			call.dispatched = true
			const output = await control.wait(
				callBuiltinTool(
					"consult_magi",
					{
						prompt: substitute(step.config.prompt, outputs, items),
						reasoning_effort: reasoningEffort ?? undefined,
					},
					toolContext,
				),
			)
			const text = toolResultToText(output!)
			yield { type: "node:token", id: step.id, text }
			return text
		}
		case "orchestrator": {
			const { assertInnerPlaybookAllowed } = await import("../inner-voice/playbook-policy")
			if (isInnerProfile(toolPermissionScope.profile)) {
				const definition = getPlaybook(playbookId)
				if (!definition) throw new Error("Inner playbook definition is missing")
				assertInnerPlaybookAllowed(definition, toolPermissionScope)
			}
			const { runOrchestrator, orchestratorCheckpointName, pruneOrchestratorCheckpoints } =
				await import("./orchestrator-runner")
			const definitionDir = runtime.playbookDir ?? playbookCwd
			let checkpoint: DurableRunState | undefined
			if (runId) {
				const workDir = join(playbookCwd, ".work")
				pruneOrchestratorCheckpoints(workDir, runId)
				checkpoint = await DurableRunState.open(
					join(workDir, orchestratorCheckpointName(runId, step.id, call.path)),
					runtime.resume?.interruptedSteps?.has(call.path ? `${call.path}/${step.id}` : step.id),
				)
				await checkpoint.flush()
			}
			return yield* consume(() =>
				runOrchestrator(
					step.config.file.startsWith("/") ? step.config.file : join(definitionDir, step.config.file),
					{
						playbookDir: definitionDir,
						workDir: playbookCwd,
						workspace,
						playbookId,
						runId,
						settings: runtime.settings,
						playbookStack: runtime.playbookStack,
						reasoningEffort,
						toolPermissionScope,
						toolContext,
						mcpHandles,
						client,
						model,
						signal,
						stepControl: control,
						stepId: step.id,
						stepLabel: step.label,
						loopPath: call.path,
						initialOutputs: Object.fromEntries(outputs),
						checkpoint,
					},
				),
			)
		}
		default:
			throw new Error("Unsupported host execution call")
	}
}
