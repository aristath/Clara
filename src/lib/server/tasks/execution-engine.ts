import type { Settings } from "$lib/types/settings"
import { createLLMClient } from "../integrations/llm"
import type { MCPClientHandle } from "../integrations/mcp"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { type ToolContext, type AgentRunOpts, type TaskEnqueueOpts } from "../tools/registry"
import { runShell } from "../integrations/shell"
import { expandPath, expandSettings, WORKSPACE_DIR } from "../core/workspace"
import { resolveAgent } from "../instructions/agents"
import { substitute } from "./substitute"
import { beginAgentWorkWhenIdle, isAgentBusy } from "../core/agent-busy"
import { currentUserId } from "../core/users"
import type { RunMode } from "$lib/run-mode"
import type { RunLogger, StepLogFn } from "./logs"
import { streamWithTools } from "./llm-loop"
import { createStepControl } from "./step-control"
import { formatLoopSummary, parseItems, parseYesNoAnswer, repairJson } from "./step-output"
import { HR } from "./execution-format"
import { yieldTokens } from "./llm-tokens"
import { runParallelLoop } from "./loop-runner"
import type {
	ExecutionEvent,
	ExecutionStep,
	ExecutionTarget,
	TaskExecutionResolver,
} from "./execution-types"
import type OpenAI from "openai"
import { errorMessage } from "$lib/errors"

export type {
	ExecutionEvent,
	ExecutionStep,
	ExecutionTarget,
	TaskExecutionResolver,
} from "./execution-types"

function agentWorkId(step: ExecutionStep, loopPath: string): string {
	return loopPath ? `${loopPath}/${step.id}` : step.id
}

function scopeEvent<T extends ExecutionEvent>(event: T, loopPath: string): T {
	if (event.type === "done") return event
	return loopPath ? { ...event, loopPath } : event
}

function isStepError(event: ExecutionEvent): boolean {
	return event.type === "node:error"
}

async function* executeSteps(
	steps: ExecutionStep[],
	outputs: Map<string, string>,
	itemStack: string[],
	client: OpenAI,
	model: string,
	mcpHandles: MCPClientHandle[],
	signal?: AbortSignal,
	loopPath = "",
	logger?: RunLogger,
	workspace: string = WORKSPACE_DIR,
	runMode: RunMode = "balanced",
	resolver?: TaskExecutionResolver,
	agentWorkOwned = false,
): AsyncGenerator<ExecutionEvent, string> {
	let lastOutput = ""
	let activeSignal = signal
	let agentWorkDepth = 0

	// Function declarations are hoisted within the scope so subagents and
	// task calls can reference each other freely.

	async function agentRunner(prompt: string, opts?: AgentRunOpts): Promise<string> {
		let systemPrompt = opts?.systemPrompt
		let temperature: number | undefined
		if (opts?.agent) {
			const resolved = await resolveAgent(opts.agent)
			if (!resolved) throw new Error(`Agent "${opts.agent}" not found`)
			systemPrompt = resolved.systemPrompt
			temperature = resolved.temperature
		}
		const subCtx: ToolContext = { agentRunner, taskRunner, taskEnqueuer }
		const runnerSignal = activeSignal ?? signal
		let result = ""
		const toolsSeen: string[] = []
		for await (const chunk of streamWithTools(client, model, prompt, mcpHandles, {
			systemPrompt,
			temperature,
			signal: runnerSignal,
			toolCtx: subCtx,
			workspace,
			runMode,
		})) {
			if (chunk.kind === "tool-call") toolsSeen.push(chunk.name)
			else if (chunk.kind === "done") result = chunk.result
		}
		if (toolsSeen.length > 0) {
			const summary = [...new Set(toolsSeen)].join(", ")
			return `[subagent: ${toolsSeen.length} tool call(s) — ${summary}]\n\n${result}`
		}
		return result
	}

	async function taskRunner(nameOrSlug: string, inputs?: Record<string, string>): Promise<string> {
		const subTask = await resolver?.resolveTask(nameOrSlug)
		if (!subTask) throw new Error(`Task "${nameOrSlug}" not found`)
		const subOutputs = new Map<string, string>(Object.entries(inputs ?? {}))
		const errors: string[] = []
		const runnerSignal = activeSignal ?? signal
		const gen = executeSteps(
			subTask.steps,
			subOutputs,
			[],
			client,
			model,
			mcpHandles,
			runnerSignal,
			"",
			undefined,
			workspace,
			runMode,
			resolver,
			agentWorkOwned || agentWorkDepth > 0,
		)
		let r = await gen.next()
		while (!r.done) {
			if (r.value.type === "node:error") errors.push(`[${r.value.label}] ${r.value.error}`)
			r = await gen.next()
		}
		if (errors.length > 0) throw new Error(`Sub-task "${nameOrSlug}" failed:\n${errors.join("\n")}`)
		return r.value
	}

	async function taskEnqueuer(nameOrSlug: string, opts?: TaskEnqueueOpts): Promise<string> {
		if (!resolver) throw new Error("Task enqueue is not available in this context")
		const item = await resolver.enqueueTask(nameOrSlug, opts)
		return JSON.stringify({
			id: item.id,
			status: item.status,
			taskId: item.taskId,
			scheduleId: item.scheduleId,
			title: item.title,
			dedupeKey: item.dedupeKey,
		})
	}

	for (const step of steps) {
		if (signal?.aborted) return lastOutput

		const stepLog = logger?.log.bind(logger)

		yield scopeEvent({ type: "node:start", id: step.id, label: step.label }, loopPath)
		stepLog?.({ eventType: "step_start", stepId: step.id, stepLabel: step.label, loopPath })

		const stepLogFn: StepLogFn = (eventType, toolName, content) =>
			stepLog?.({ eventType, stepId: step.id, stepLabel: step.label, loopPath, toolName, content })

		let stepErrored = false
		const stepControl = createStepControl(step, signal)
		const stepSignal = stepControl.signal
		activeSignal = stepSignal

		const acquireAgentWork = async () => {
			if (agentWorkOwned || agentWorkDepth > 0) return () => {}
			const release = await stepControl.suspend(beginAgentWorkWhenIdle("task", agentWorkId(step, loopPath), { signal: stepSignal }))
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
			if (!agentWorkOwned && agentWorkDepth <= 0 && isAgentBusy()) {
				yield scopeEvent({ type: "node:waiting", id: step.id, label: step.label, reason: "agent_idle" }, loopPath)
				stepLog?.({ eventType: "agent_wait", stepId: step.id, stepLabel: step.label, loopPath, content: "Waiting for agent idle before LLM work." })
			}
			const releaseAgentWork = await acquireAgentWork()
			try {
				const gen = create()
				let r = await stepControl.wait(gen.next())
				while (!r.done) { yield scopeEvent(r.value, loopPath); r = await stepControl.wait(gen.next()) }
				return r.value
			} finally {
				releaseAgentWork()
			}
		}

		try {
			if (step.type === "prompt") {
				const toolCtx: ToolContext = { agentRunner, taskRunner, taskEnqueuer }
				const content = substitute(step.config.prompt, outputs, itemStack)
				const gen = consumeAgentTokens(() => yieldTokens(step.id, client, model, content, mcpHandles, { signal: stepSignal, toolCtx, logFn: stepLogFn, workspace, runMode }))
				let r = await stepControl.wait(gen.next())
				while (!r.done) { yield r.value; r = await stepControl.wait(gen.next()) }
				let output = r.value
				if (!output.trim()) throw new Error("Step produced no output")
				if (step.config.outputType === "json") output = repairJson(output)
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output }, loopPath)

			} else if (step.type === "condition") {
				const q = substitute(step.config.question, outputs, itemStack)
				const prompt = lastOutput
					? `Context:\n---\n${lastOutput}\n---\n\nAnswer with a single word, yes or no: ${q}`
					: `Answer with a single word, yes or no: ${q}`
				const gen = consumeAgentTokens(() => yieldTokens(step.id, client, model, prompt, mcpHandles, { signal: stepSignal, toolCtx: { agentRunner, taskRunner, taskEnqueuer }, logFn: stepLogFn, workspace, runMode }))
				let r = await stepControl.wait(gen.next())
				while (!r.done) { yield r.value; r = await stepControl.wait(gen.next()) }
				const branch = parseYesNoAnswer(r.value)
				const answer = branch === "true" ? "yes" : "no"
				outputs.set(step.id, answer)
				lastOutput = answer
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: answer })
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output: answer }, loopPath)

				const branchSteps = branch === "true" ? step.yes : step.no
				const branchGen = executeSteps(branchSteps, outputs, itemStack, client, model, mcpHandles, stepSignal, loopPath, logger, workspace, runMode, resolver, agentWorkOwned)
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
				const command = expandPath(substitute(step.config.command, outputs, itemStack), workspace)
				const cwd = step.config.cwd ? expandPath(substitute(step.config.cwd, outputs, itemStack), workspace) : undefined
				yield scopeEvent({ type: "node:token", id: step.id, text: `${HR}\n[SHELL]\n$ ${command}\n${cwd ? `(cwd: ${cwd})\n` : ""}${HR}\n` }, loopPath)
				stepLogFn("shell_command", undefined, command + (cwd ? `\n(cwd: ${cwd})` : ""))
				const { stdout, stderr, exitCode } = await stepControl.wait(runShell(command, cwd, step.config.timeout, {
					ASSISTANT_USER_ID: currentUserId(),
				}))
				const parts: string[] = []
				if (stdout.trim()) parts.push(stdout.trim())
				if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`)
				if (exitCode !== null && exitCode !== 0) parts.push(`[exit ${exitCode}]`)
				const output = parts.join("\n") || "(no output)"
				yield scopeEvent({ type: "node:token", id: step.id, text: `${output}\n${HR}\n` }, loopPath)
				stepLogFn("shell_result", undefined, output)
				if (exitCode !== null && exitCode !== 0) {
					throw new Error(`Shell command exited with code ${exitCode}`)
				}
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output }, loopPath)

			} else if (step.type === "magi") {
				const agent = await stepControl.wait(resolveAgent("magi"))
				if (!agent) throw new Error("MAGI agent not found — check agents/magi.md")
				const toolCtx: ToolContext = { agentRunner, taskRunner, taskEnqueuer }
				const content = substitute(step.config.prompt, outputs, itemStack)
				const gen = consumeAgentTokens(() => yieldTokens(step.id, client, model, content, mcpHandles, {
					systemPrompt: agent.systemPrompt || undefined,
					temperature: agent.temperature,
					signal: stepSignal,
					toolCtx,
					logFn: stepLogFn,
					workspace,
					runMode,
				}))
				let r = await stepControl.wait(gen.next())
				while (!r.done) { yield r.value; r = await stepControl.wait(gen.next()) }
				let output = r.value
				if (!output.trim()) throw new Error("Step produced no output")
				if (step.config.outputType === "json") output = repairJson(output)
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield scopeEvent({ type: "magi:output", id: step.id, label: step.label, output }, loopPath)
				yield scopeEvent({ type: "node:complete", id: step.id, label: step.label, output }, loopPath)

			} else if (step.type === "until") {
				const untilStep = step as Extract<ExecutionStep, { type: "until" }>
				const maxIter = untilStep.config.maxIterations
				let approved = false
				let iterOutputs = new Map(outputs)

				for (let iter = 0; iter < maxIter; iter++) {
					if (stepSignal?.aborted) break
					const iterPath = loopPath ? `${loopPath}/${step.id}[${iter}]` : `${step.id}[${iter}]`
					const bodyOutputs = new Map(iterOutputs)
					const gen = executeSteps(untilStep.body, bodyOutputs, itemStack, client, model, mcpHandles, stepSignal, iterPath, logger, workspace, runMode, resolver, agentWorkOwned)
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
						break
					}

					// Evaluate exit condition against last body output
					const condPrompt = lastBodyOutput
						? `Context:\n---\n${lastBodyOutput}\n---\n\nAnswer with a single word, yes or no: ${untilStep.config.condition}`
						: `Answer with a single word, yes or no: ${untilStep.config.condition}`
					const condGen = consumeAgentTokens(() => yieldTokens(step.id, client, model, condPrompt, mcpHandles, { signal: stepSignal, logFn: stepLogFn, workspace, runMode }))
					let cr = await stepControl.wait(condGen.next())
					while (!cr.done) { yield cr.value; cr = await stepControl.wait(condGen.next()) }
					if (parseYesNoAnswer(cr.value) === "true") { approved = true; break }
				}

				// Merge final iteration outputs into parent so subsequent steps can reference them
				for (const [k, v] of iterOutputs) outputs.set(k, v)
				if (!stepErrored) {
					const result = approved ? "approved" : `not approved after ${maxIter} iterations`
					outputs.set(step.id, result)
					lastOutput = result
					stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: result })
					yield scopeEvent({
						type: "node:complete",
						id: step.id,
						label: step.label,
						output: approved ? "Approved" : `Not approved after ${maxIter} iterations — skipping`,
					}, loopPath)
				}

			} else {
				// loop
				const loopStep = step as Extract<ExecutionStep, { type: "loop" }>
				const sourceOutput = outputs.get(loopStep.config.stepId) ?? ""
				const parsedItems = parseItems(sourceOutput, loopStep.config.parseAs)
				const items = parsedItems.items
				if (parsedItems.warning) {
					yield scopeEvent({ type: "node:warn", id: loopStep.id, label: loopStep.label, warning: parsedItems.warning }, loopPath)
				}
				const concurrency = Math.max(1, loopStep.config.concurrency ?? 1)
				let iterationOutputs: string[]
				let childErrored = false

				if (concurrency === 1) {
					iterationOutputs = []
					for (let idx = 0; idx < items.length; idx++) {
						if (stepSignal?.aborted) break
						const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
						const iterOutputs = new Map(outputs)
						const innerStack = [items[idx], ...itemStack]
						const gen = executeSteps(loopStep.body, iterOutputs, innerStack, client, model, mcpHandles, stepSignal, iterPath, logger, workspace, runMode, resolver, agentWorkOwned)
						let r = await stepControl.wait(gen.next())
						while (!r.done) {
							if (isStepError(r.value)) childErrored = true
							yield r.value
							r = await stepControl.wait(gen.next())
						}
						iterationOutputs.push(r.value)
						if (childErrored) break
					}
				} else {
					const snapshotOutputs = new Map(outputs)
					const parallelGen = runParallelLoop(
						items,
						concurrency,
						(loopItem, idx) => {
							const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
							const innerStack = [loopItem, ...itemStack]
							return executeSteps(loopStep.body, new Map(snapshotOutputs), innerStack, client, model, mcpHandles, stepSignal, iterPath, logger, workspace, runMode, resolver, agentWorkOwned)
						},
						stepSignal,
						(idx) => {
							const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
							return { id: loopStep.id, label: `${loopStep.label} [${idx}]`, loopPath: iterPath }
						},
					)
					let r = await stepControl.wait(parallelGen.next())
					while (!r.done) {
						if (isStepError(r.value)) childErrored = true
						yield r.value
						r = await stepControl.wait(parallelGen.next())
					}
					iterationOutputs = r.value
				}

				// Keep a bounded fan-in summary so downstream steps can reason about
				// loop results without inheriting the full per-iteration context.
				const summary = formatLoopSummary(items.length, iterationOutputs)
				outputs.set(loopStep.id, summary)
				lastOutput = summary
				if (childErrored) {
					stepErrored = true
				} else {
					stepLog?.({ eventType: "step_end", stepId: loopStep.id, stepLabel: loopStep.label, loopPath })
					yield scopeEvent({
						type: "node:complete",
						id: loopStep.id,
						label: loopStep.label,
						output: summary,
					}, loopPath)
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
	runMode: RunMode = "balanced",
	resolver?: TaskExecutionResolver,
): AsyncGenerator<ExecutionEvent> {
	const resolved = expandSettings(settings)
	const client = createLLMClient(resolved.llmBaseUrl, resolved.llmApiKey)
	const model = resolved.defaultModel
	const mcpHandles = await getOrCreatePool(resolved.mcpServers ?? [])
	const workspace = resolved.workspace || WORKSPACE_DIR

	const outputs = new Map<string, string>(Object.entries(initialOutputs ?? {}))
	const gen = executeSteps(target.steps, outputs, [], client, model, mcpHandles, signal, "", logger, workspace, runMode, resolver)
	let r = await gen.next()
	while (!r.done) { yield r.value; r = await gen.next() }
	yield { type: "done" }
}
