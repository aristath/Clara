import { assertToolAllowed } from "../tools/permissions"
import { isInnerProfile } from "@clara/shared"
import { subconciousConnection } from "../integrations/subconcious"
import type { Settings } from "$lib/types/settings"
import { createLLMClient } from "../integrations/llm"
import type { MCPClientHandle } from "../integrations/mcp"
import { acquireMcpPool } from "../integrations/mcp-pool"
import {
	defaultWorkspace,
	ensurePlaybookWorkspace,
	expandPath,
	expandSettings,
	resolvePlaybookCwd,
} from "../core/workspace"
import { resolveAgent } from "../instructions/agents"
import { listSkills, type Skill } from "../instructions/skills"
import { substitute } from "./substitute"
import { beginAgentWork, beginAgentWorkWhenIdle, isAgentBusy } from "../core/agent-busy"
import { errorMessage, resolveReasoningEffort } from "@clara/shared"
import type { RunLogger, StepLogFn } from "../observability/run-logs"
import type { ToolPermissionScope } from "../tools/permissions"
import { createStepControl } from "./step-control"
import { normalizeJsonOutput, parseYesNoAnswer } from "./step-output"
import { yieldTokens } from "./llm-tokens"
import { runLoopStep } from "./loop-step"
import { llmString } from "../llm/strings"
import {
	assertShellStepSucceeded,
	prepareShellStep,
	runPreparedShellStep,
	shellCommandLog,
	shellResultText,
	shellStartText,
} from "./shell-step"
import { prepareToolStep, runPreparedToolStep, toolResultText, toolStartText } from "./tool-step"
import { createAgentToolContext } from "./agent-tool-context"
import { durableStateKey, DurableRunState } from "./durable-run-state"
import { getPlaybook } from "./definitions"
import { join } from "node:path"
import type { ExecutionEvent, ExecutionStep, ExecutionTarget, PlaybookExecutionResumeState } from "./execution-types"
import type OpenAI from "openai"

export type { ExecutionEvent, ExecutionStep, ExecutionTarget, PlaybookExecutionResumeState } from "./execution-types"

function agentWorkId(step: ExecutionStep, loopPath: string): string {
	return loopPath ? `${loopPath}/${step.id}` : step.id
}

// One-line, human-readable summary of what a step does. Capped so a long
// command/prompt stays compact in run views.
function summarizeStep(step: ExecutionStep): string | undefined {
	let raw: string | undefined
	switch (step.type) {
		case "shell":
			raw = step.config.command
			break
		case "orchestrator":
			raw = "orchestrator"
			break
		case "tool": {
			const args = step.config.args ? Object.keys(step.config.args).join(", ") : ""
			raw = args ? `${step.config.tool}(${args})` : step.config.tool
			break
		}
		case "prompt":
		case "magi":
			raw = step.config.prompt
			break
		case "condition":
			raw = step.config.question
			break
		case "loop":
			raw = step.config.itemsFrom ? `loop ${step.config.itemsFrom}` : "loop"
			break
		case "until":
			raw = step.config.condition ? `until ${step.config.condition}` : "until"
			break
	}
	const oneLine = raw?.replace(/\s+/g, " ").trim()
	if (!oneLine) return undefined
	return oneLine.length > 80 ? `${oneLine.slice(0, 79)}…` : oneLine
}

function scopeEvent<T extends ExecutionEvent>(event: T, loopPath: string): T {
	if (event.type === "done") return event
	return loopPath ? { ...event, loopPath } : event
}

function stepInstanceKey(stepId: string, loopPath: string): string {
	return loopPath ? `${loopPath}/${stepId}` : stepId
}

function isStepError(event: ExecutionEvent): boolean {
	return event.type === "node:error"
}

function normalizeOutputForStep(step: ExecutionStep, output: string): string {
	return "outputType" in step.config && step.config.outputType === "json" ? normalizeJsonOutput(output) : output
}

function untilStopConditionMet(step: Extract<ExecutionStep, { type: "until" }>, outputs: Map<string, string>): boolean {
	const { stopStepId } = step.config
	if (!stopStepId) return false
	const raw = outputs.get(stopStepId)
	if (raw === undefined) throw new Error(`Until step "${step.id}" could not read stop step "${stopStepId}"`)
	const parsed: unknown = JSON.parse(normalizeJsonOutput(raw))
	const value = step.config.stopPath ? selectJsonPath(parsed, step.config.stopPath) : parsed
	return sameScalar(value, step.config.stopEquals)
}

function selectJsonPath(value: unknown, path: string): unknown {
	let current = value
	for (const segment of path.split(".").filter(Boolean)) {
		if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined
		current = (current as Record<string, unknown>)[segment]
	}
	return current
}

function sameScalar(value: unknown, expected: string | number | boolean | null | undefined): boolean {
	if (expected === undefined) return value === true
	return (
		(value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") &&
		Object.is(value, expected)
	)
}

interface StepExecutionState {
	outputs: Map<string, string>
	itemStack: string[]
}

interface ExecutionRuntime {
	settings: Settings
	playbookStack: string[]
	client: OpenAI
	model: string
	mcpHandles: MCPClientHandle[]
	signal?: AbortSignal
	logger?: RunLogger
	workspace: string
	playbookId: string
	playbookCwd: string
	playbookCwdResolver: (playbookId: string) => string
	playbookDir?: string
	runId?: string
	reasoningEffort?: string | null
	toolPermissionScope: ToolPermissionScope
	resume?: PlaybookExecutionResumeState
	agentWorkOwned: boolean
	ignoreAgentIdle: boolean
	skills: Skill[]
	durableState?: DurableRunState
}

export interface ExecutionOptions {
	toolPermissionScope?: ToolPermissionScope
	playbookStack?: string[]
	agentWorkOwned?: boolean
	ignoreAgentIdle?: boolean
	/** Durable run id — enables per-run orchestrator checkpointing/resume when set. */
	runId?: string
}

function activeLoopItem(itemStack: string[]): string | undefined {
	return itemStack[0]
}

async function* executeSteps(
	steps: ExecutionStep[],
	state: StepExecutionState,
	runtime: ExecutionRuntime,
	loopPath = "",
): AsyncGenerator<ExecutionEvent, string> {
	const { outputs, itemStack } = state
	const {
		client,
		model,
		mcpHandles,
		signal,
		logger,
		workspace,
		playbookId,
		playbookCwd,
		playbookCwdResolver,
		playbookDir,
		runId,
		reasoningEffort,
		toolPermissionScope,
		resume,
		agentWorkOwned,
		ignoreAgentIdle,
		skills,
		durableState,
	} = runtime
	let lastOutput = ""
	let activeSignal = signal
	let agentWorkDepth = 0
	const toolContext = createAgentToolContext({
		reasoningSettings: runtime.settings,
		client,
		model,
		mcpHandles,
		workspace,
		playbookId,
		playbookCwd,
		playbookCwdResolver,
		reasoningEffort,
		toolPermissionScope,
		skills,
		signal: () => activeSignal ?? signal,
	})

	for (const step of steps) {
		if (signal?.aborted) return lastOutput
		const resumeKey = stepInstanceKey(step.id, loopPath)
		const resumedOutput = resume?.completedOutputs.get(resumeKey)
		if (resumedOutput !== undefined && step.type !== "condition") {
			outputs.set(step.id, resumedOutput)
			lastOutput = resumedOutput
			continue
		}
		const stateKey = durableStateKey(step.id, loopPath)
		if (durableState?.get(stateKey) === "done" && step.type !== "condition") {
			continue
		}

		const stepLog = logger?.log.bind(logger)

		if (resumedOutput === undefined) {
			const loopItem = activeLoopItem(itemStack)
			if (durableState) {
				const existing = durableState.get(stateKey)
				if (loopItem && step.type !== "loop") {
					await durableState.set(stateKey, loopItem)
				} else if (step.type !== "loop" || !existing || existing === "done") {
					await durableState.set(stateKey, "running")
				}
			}
			yield scopeEvent(
				{ type: "node:start", id: step.id, label: step.label, summary: summarizeStep(step) },
				loopPath,
			)
			stepLog?.({ eventType: "step_start", stepId: step.id, stepLabel: step.label, loopPath })
		}

		const stepLogFn: StepLogFn = (eventType, toolName, content) =>
			stepLog?.({ eventType, stepId: step.id, stepLabel: step.label, loopPath, toolName, content })

		let stepErrored = false
		const stepControl = createStepControl(step, signal)
		const stepSignal = stepControl.signal
		const childRuntime: ExecutionRuntime = { ...runtime, signal: stepSignal }
		activeSignal = stepSignal

		const acquireAgentWork = async () => {
			if (agentWorkOwned || agentWorkDepth > 0)
				return () => {
					/* no-op release: agent work already owned by an outer scope */
				}
			const id = agentWorkId(step, loopPath)
			const release = await stepControl.suspend(
				ignoreAgentIdle
					? Promise.resolve(
							beginAgentWork(isInnerProfile(toolPermissionScope.profile) ? "inner" : "playbook", id),
						)
					: beginAgentWorkWhenIdle("playbook", id, { signal: stepSignal }),
			)
			agentWorkDepth++
			let released = false
			return () => {
				if (released) return
				released = true
				agentWorkDepth--
				release()
			}
		}

		const consumeAgentTokens = async function* (
			create: () => AsyncGenerator<ExecutionEvent, string>,
		): AsyncGenerator<ExecutionEvent, string> {
			if (!agentWorkOwned && !ignoreAgentIdle && agentWorkDepth <= 0 && isAgentBusy()) {
				yield scopeEvent(
					{ type: "node:waiting", id: step.id, label: step.label, reason: "agent_idle" },
					loopPath,
				)
				stepLog?.({
					eventType: "agent_wait",
					stepId: step.id,
					stepLabel: step.label,
					loopPath,
					content: "Waiting for agent idle before LLM work.",
				})
			}
			const releaseAgentWork = await acquireAgentWork()
			try {
				const gen = create()
				let r = await stepControl.wait(gen.next())
				while (!r.done) {
					yield scopeEvent(r.value, loopPath)
					r = await stepControl.wait(gen.next())
				}
				return r.value
			} finally {
				releaseAgentWork()
			}
		}

		try {
			if (step.type === "prompt") {
				const content = substitute(step.config.prompt, outputs, itemStack)
				const gen = consumeAgentTokens(() =>
					yieldTokens(step.id, client, model, content, mcpHandles, {
						signal: stepSignal,
						toolCtx: toolContext,
						toolPermissionScope,
						logFn: stepLogFn,
						workspace,
						playbookId,
						playbookCwd,
						playbookCwdResolver,
						reasoningEffort,
					}),
				)
				let r = await stepControl.wait(gen.next())
				while (!r.done) {
					yield r.value
					r = await stepControl.wait(gen.next())
				}
				let output = r.value
				if (!output.trim()) throw new Error("Step produced no output")
				output = normalizeOutputForStep(step, output)
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output }, loopPath)
			} else if (step.type === "condition") {
				let answer = resumedOutput
				if (answer === undefined) {
					const q = substitute(step.config.question, outputs, itemStack)
					const prompt = lastOutput
						? llmString("playbooks.condition_prompt_with_context", { context: lastOutput, question: q })
						: llmString("playbooks.condition_prompt", { question: q })
					const gen = consumeAgentTokens(() =>
						yieldTokens(step.id, client, model, prompt, mcpHandles, {
							signal: stepSignal,
							toolCtx: toolContext,
							toolPermissionScope,
							logFn: stepLogFn,
							workspace,
							playbookId,
							playbookCwd,
							playbookCwdResolver,
							reasoningEffort,
						}),
					)
					let r = await stepControl.wait(gen.next())
					while (!r.done) {
						yield r.value
						r = await stepControl.wait(gen.next())
					}
					const branch = parseYesNoAnswer(r.value)
					answer = branch === "true" ? "yes" : "no"
					outputs.set(step.id, answer)
					lastOutput = answer
					stepLog?.({
						eventType: "step_end",
						stepId: step.id,
						stepLabel: step.label,
						loopPath,
						content: answer,
					})
					yield scopeEvent(
						{ type: "node:complete", id: step.id, label: step.label, output: answer },
						loopPath,
					)
				} else {
					outputs.set(step.id, answer)
					lastOutput = answer
				}
				const branch = parseYesNoAnswer(answer)

				const branchSteps = branch === "true" ? step.yes : step.no
				const branchGen = executeSteps(branchSteps, { outputs, itemStack }, childRuntime, loopPath)
				let br = await stepControl.wait(branchGen.next())
				let branchErrored = false
				while (!br.done) {
					if (isStepError(br.value)) branchErrored = true
					yield br.value
					br = await stepControl.wait(branchGen.next())
				}
				if (br.value) lastOutput = br.value
				if (branchErrored) stepErrored = true
			} else if (step.type === "shell") {
				assertToolAllowed(toolPermissionScope, "run_shell")
				const shellStep = prepareShellStep(
					step,
					outputs,
					itemStack,
					workspace,
					playbookId,
					playbookCwd,
					playbookCwdResolver,
				)
				yield scopeEvent({ type: "node:token", id: step.id, text: shellStartText(shellStep) }, loopPath)
				stepLogFn("shell_command", undefined, shellCommandLog(shellStep))
				const result = await stepControl.wait(runPreparedShellStep(shellStep))
				let output = result.output
				yield scopeEvent({ type: "node:token", id: step.id, text: shellResultText(output) }, loopPath)
				stepLogFn("shell_result", undefined, output)
				assertShellStepSucceeded(result)
				output = normalizeOutputForStep(step, output)
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output }, loopPath)
			} else if (step.type === "orchestrator") {
				const { assertInnerPlaybookAllowed } = await import("../inner-voice/playbook-policy")
				const definition = getPlaybook(playbookId)
				if (isInnerProfile(toolPermissionScope.profile)) {
					if (!definition) throw new Error("Inner playbook definition is missing")
					assertInnerPlaybookAllowed(definition, toolPermissionScope)
				}
				const { runOrchestrator, pruneOrchestratorCheckpoints } = await import("./orchestrator-runner")
				const orchestratorConfig = step.config
				// Orchestrator scripts and their step files live in the playbook definition
				// directory (playbookDir), while playbookCwd is the runtime working/artifacts dir.
				const definitionDir = playbookDir ?? playbookCwd
				const orchestratorPath = orchestratorConfig.file.startsWith("/")
					? orchestratorConfig.file
					: join(definitionDir, orchestratorConfig.file)
				const runLogger = logger?.log.bind(logger)
				// Per-run checkpoint: keyed by runId so a fresh run never replays a prior
				// run's cached calls — only a genuine resume of the same run does. Cleared
				// on success; left in place on failure so the resumed run can replay.
				let checkpointStore: DurableRunState | undefined
				let checkpoint:
					| { get: (k: string) => string | undefined; set: (k: string, v: string) => Promise<void> }
					| undefined
				if (runId) {
					const workDir = join(playbookCwd, ".work")
					pruneOrchestratorCheckpoints(workDir, runId) // sweep checkpoints from crashed, never-resumed runs
					const store = await DurableRunState.open(join(workDir, `orchestrator.${runId}.json`))
					checkpointStore = store
					checkpoint = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) }
				}
				// Run through consumeAgentTokens so the orchestrator waits for the agent to
				// be idle before doing LLM work, like every other LLM-bearing step type.
				const gen = consumeAgentTokens(() =>
					runOrchestrator(orchestratorPath, {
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
						signal: stepSignal,
						stepControl,
						stepId: step.id,
						stepLabel: step.label,
						loopPath,
						logFn: (eventType, toolName, content) =>
							runLogger?.({
								eventType,
								stepId: step.id,
								stepLabel: step.label,
								loopPath,
								toolName,
								content,
							}),
						initialOutputs: Object.fromEntries(outputs),
						checkpoint,
					}),
				)
				let or = await stepControl.wait(gen.next())
				let orchestratorOutput = ""
				while (!or.done) {
					yield or.value
					or = await stepControl.wait(gen.next())
				}
				orchestratorOutput = or.value
				outputs.set(step.id, orchestratorOutput)
				lastOutput = orchestratorOutput
				stepLog?.({
					eventType: "step_end",
					stepId: step.id,
					stepLabel: step.label,
					loopPath,
					content: orchestratorOutput,
				})
				yield scopeEvent(
					{ type: "node:complete", id: step.id, label: step.label, output: orchestratorOutput },
					loopPath,
				)
				// The durable runner records the completed output before asking for the
				// next event. Keep helper results replayable until that acknowledgement.
				await checkpointStore?.removeFile()
			} else if (step.type === "tool") {
				const toolStep = prepareToolStep(
					step,
					outputs,
					itemStack,
					workspace,
					playbookId,
					playbookCwd,
					playbookCwdResolver,
				)
				yield scopeEvent({ type: "node:token", id: step.id, text: toolStartText(toolStep) }, loopPath)
				stepLogFn("tool_call", toolStep.toolName, JSON.stringify(toolStep.args, null, 2))
				let output = await stepControl.wait(
					runPreparedToolStep(toolStep, mcpHandles, toolContext, toolPermissionScope),
				)
				yield scopeEvent({ type: "node:token", id: step.id, text: toolResultText(toolStep, output) }, loopPath)
				stepLogFn("tool_result", toolStep.toolName, output)
				output = normalizeOutputForStep(step, output)
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output }, loopPath)
			} else if (step.type === "magi") {
				const agent = await stepControl.wait(resolveAgent("magi"))
				if (!agent) throw new Error("MAGI agent not found — check agents/magi.md")
				const content = substitute(step.config.prompt, outputs, itemStack)
				const gen = consumeAgentTokens(() =>
					yieldTokens(step.id, client, model, content, mcpHandles, {
						systemPrompt: agent.systemPrompt || undefined,
						temperature: agent.temperature,
						signal: stepSignal,
						toolCtx: toolContext,
						toolPermissionScope,
						logFn: stepLogFn,
						workspace,
						playbookId,
						playbookCwd,
						playbookCwdResolver,
						reasoningEffort,
					}),
				)
				let r = await stepControl.wait(gen.next())
				while (!r.done) {
					yield r.value
					r = await stepControl.wait(gen.next())
				}
				let output = r.value
				if (!output.trim()) throw new Error("Step produced no output")
				output = normalizeOutputForStep(step, output)
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield scopeEvent({ type: "magi:output", id: step.id, label: step.label, output }, loopPath)
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output }, loopPath)
			} else if (step.type === "until") {
				const untilStep = step
				const maxIter = untilStep.config.maxIterations
				let approved = false
				const iterOutputs = new Map(outputs)

				for (let iter = 0; iter < maxIter; iter++) {
					if (stepSignal?.aborted) break
					const iterPath = loopPath ? `${loopPath}/${step.id}[${iter}]` : `${step.id}[${iter}]`
					const bodyOutputs = new Map(iterOutputs)
					const gen = executeSteps(
						untilStep.body,
						{ outputs: bodyOutputs, itemStack },
						childRuntime,
						iterPath,
					)
					let r = await stepControl.wait(gen.next())
					let bodyErrored = false
					while (!r.done) {
						if (isStepError(r.value)) bodyErrored = true
						yield r.value
						r = await stepControl.wait(gen.next())
					}
					const lastBodyOutput = r.value

					// Carry body outputs forward so next iteration can see them
					for (const [k, v] of bodyOutputs) iterOutputs.set(k, v)
					if (bodyErrored) {
						stepErrored = true
						lastOutput = lastBodyOutput
						const error = `Child step failed in iteration ${iter + 1}`
						stepLog?.({
							eventType: "step_error",
							stepId: step.id,
							stepLabel: step.label,
							loopPath,
							content: error,
						})
						yield scopeEvent({ type: "node:error", id: step.id, label: step.label, error }, loopPath)
						break
					}

					if (untilStep.config.stopStepId) {
						if (untilStopConditionMet(untilStep, iterOutputs)) {
							approved = true
							break
						}
					} else {
						const condition = untilStep.config.condition ?? ""
						const condPrompt = lastBodyOutput
							? llmString("playbooks.condition_prompt_with_context", {
									context: lastBodyOutput,
									question: condition,
								})
							: llmString("playbooks.condition_prompt", { question: condition })
						const condGen = consumeAgentTokens(() =>
							yieldTokens(step.id, client, model, condPrompt, mcpHandles, {
								signal: stepSignal,
								toolCtx: toolContext,
								toolPermissionScope,
								logFn: stepLogFn,
								workspace,
								playbookId,
								playbookCwd,
								playbookCwdResolver,
								reasoningEffort,
							}),
						)
						let cr = await stepControl.wait(condGen.next())
						while (!cr.done) {
							yield cr.value
							cr = await stepControl.wait(condGen.next())
						}
						if (parseYesNoAnswer(cr.value) === "true") {
							approved = true
							break
						}
					}
				}

				// Merge final iteration outputs into parent so subsequent steps can reference them
				for (const [k, v] of iterOutputs) outputs.set(k, v)
				if (!stepErrored) {
					const result = approved ? "approved" : `not approved after ${maxIter} iterations`
					outputs.set(step.id, result)
					lastOutput = result
					stepLog?.({
						eventType: "step_end",
						stepId: step.id,
						stepLabel: step.label,
						loopPath,
						content: result,
					})
					yield scopeEvent(
						{
							type: "node:complete",
							id: step.id,
							label: step.label,
							output: approved ? "Approved" : `Not approved after ${maxIter} iterations — skipping`,
						},
						loopPath,
					)
				}
			} else {
				// loop
				const loopStep = step
				const gen = runLoopStep(
					loopStep,
					outputs,
					itemStack,
					loopPath,
					workspace,
					playbookId,
					playbookCwd,
					playbookCwdResolver,
					durableState,
					stepSignal,
					stepControl,
					(body, iterOutputs, innerStack, iterPath) =>
						executeSteps(body, { outputs: iterOutputs, itemStack: innerStack }, childRuntime, iterPath),
				)
				let r = await stepControl.wait(gen.next())
				while (!r.done) {
					yield r.value
					r = await stepControl.wait(gen.next())
				}
				const { summary, childErrored } = r.value

				// Keep a bounded fan-in summary so downstream steps can reason about
				// loop results without inheriting the full per-iteration context.
				outputs.set(loopStep.id, summary)
				lastOutput = summary
				if (childErrored) {
					stepErrored = true
					const error = "Child step failed"
					stepLog?.({
						eventType: "step_error",
						stepId: loopStep.id,
						stepLabel: loopStep.label,
						loopPath,
						content: error,
					})
					yield scopeEvent({ type: "node:error", id: loopStep.id, label: loopStep.label, error }, loopPath)
				} else {
					stepLog?.({ eventType: "step_end", stepId: loopStep.id, stepLabel: loopStep.label, loopPath })
					yield scopeEvent(
						{
							type: "node:complete",
							id: loopStep.id,
							label: loopStep.label,
							output: summary,
						},
						loopPath,
					)
				}
			}
		} catch (err: unknown) {
			if (signal?.aborted) return lastOutput
			const message = errorMessage(err)
			stepLog?.({ eventType: "step_error", stepId: step.id, stepLabel: step.label, loopPath, content: message })
			yield scopeEvent({ type: "node:error", id: step.id, label: step.label, error: message }, loopPath)
			stepErrored = true
		} finally {
			stepControl.clear()
			activeSignal = signal
		}

		if (stepErrored) return lastOutput
		if (durableState) {
			if (activeLoopItem(itemStack)) {
				await durableState.delete(stateKey)
			} else {
				await durableState.set(stateKey, "done")
			}
		}
	}

	return lastOutput
}

// ── Public entry point ────────────────────────────────────────────────────

export async function* executeExecutionTarget(
	target: ExecutionTarget,
	settings: Settings,
	signal?: AbortSignal,
	logger?: RunLogger,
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
	const client = createLLMClient(resolved.llmBaseUrl, resolved.llmApiKey)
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
		await ensurePlaybookWorkspace(playbookCwd)
		const skills = await listSkills()
		const durableState = target.statePath
			? await DurableRunState.open(
					expandPath(target.statePath, { workspace, playbookId, playbookCwd, playbookCwdResolver }),
				)
			: undefined

		const outputs = new Map<string, string>(Object.entries(initialOutputs ?? {}))
		const gen = executeSteps(
			target.steps,
			{ outputs, itemStack: [] },
			{
				settings: resolved,
				playbookStack: options.playbookStack ?? [target.id],
				client,
				model,
				mcpHandles,
				signal,
				logger,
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
				ignoreAgentIdle: options.ignoreAgentIdle === true || isInnerProfile(toolPermissionScope.profile),
				skills,
				durableState,
			},
		)
		let r = await gen.next()
		let hadError = false
		while (!r.done) {
			if (r.value.type === "node:error") hadError = true
			yield r.value
			r = await gen.next()
		}
		if (!signal?.aborted && !hadError) await durableState?.removeFile()
		yield signal?.aborted ? { type: "cancelled" } : { type: "done" }
	} finally {
		await mcpLease.release()
	}
}
