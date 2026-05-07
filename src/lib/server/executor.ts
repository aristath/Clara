import type { Settings } from "./settings"
import { createLLMClient } from "./llm"
import { toOpenAITools, callMCPTool, type MCPClientHandle } from "./mcp"
import { getOrCreatePool } from "./mcp-pool"
import { getBuiltinToolDefinitions, callBuiltinTool, type ToolContext, type AgentRunOpts, type PipelineEnqueueOpts } from "./tools"
import { isToolCacheable } from "./executor-tool-cache"
import { extractXmlToolCalls, stripXmlToolCalls } from "./xml-tool-calls"
import { runShell } from "./shell"
import { expandPath, expandPaths, expandSettings, WORKSPACE_DIR } from "./workspace"
import { resolveAgent } from "./agents"
import { substitute } from "./substitute"
import { extractJsonBlock } from "./extract-json"
import { beginAgentWorkWhenIdle, isAgentBusy } from "./agent-busy"
import { jsonrepair } from "jsonrepair"
import { runModeInstruction, type RunMode } from "$lib/run-mode"
import type { RunLogger, StepLogFn } from "./run-log"
import type OpenAI from "openai"

export type ExecutionEvent =
	| { type: "node:start";    id: string; label: string }
	| { type: "node:waiting";  id: string; label: string; reason: string }
	| { type: "node:token";    id: string; text: string }
	| { type: "node:complete"; id: string; label: string; output: string }
	| { type: "node:skip";     id: string; label: string }
	| { type: "node:warn";     id: string; label: string; warning: string }
	| { type: "node:error";    id: string; label: string; error: string }
	| { type: "magi:output";   id: string; label: string; output: string }
	| { type: "done" }

export interface PromptStepConfig {
	prompt: string
	outputType?: "text" | "json"
}

export interface ConditionStepConfig {
	question: string
}

export interface LoopStepConfig {
	stepId: string
	parseAs: "lines" | "json-array"
	concurrency?: number
}

export interface UntilStepConfig {
	condition: string
	maxIterations: number
}

export interface ShellStepConfig {
	command: string
	cwd?: string
	timeout?: number
}

export interface ExecutionStepBase {
	id: string
	label: string
	timeout?: number
}

export type ExecutionStep =
	| (ExecutionStepBase & { type: "prompt";    config: PromptStepConfig })
	| (ExecutionStepBase & { type: "condition"; config: ConditionStepConfig; yes: ExecutionStep[]; no: ExecutionStep[] })
	| (ExecutionStepBase & { type: "loop";      config: LoopStepConfig;      body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "until";     config: UntilStepConfig;     body: ExecutionStep[] })
	| (ExecutionStepBase & { type: "magi";      config: PromptStepConfig })
	| (ExecutionStepBase & { type: "shell";     config: ShellStepConfig })

export interface ExecutionTarget {
	id: string
	name: string
	steps: ExecutionStep[]
}

export interface PipelineExecutionResolver {
	resolvePipeline(nameOrSlug: string): Promise<ExecutionTarget | null>
	enqueuePipeline(nameOrSlug: string, opts?: PipelineEnqueueOpts): Promise<{
		id: string
		status: string
		pipelineId: string
		scheduleId: string
		title: string | null
		dedupeKey: string | null
	}>
}

function parseItems(raw: string, parseAs: "lines" | "json-array"): { items: string[]; warning?: string } {
	if (parseAs === "json-array") {
		try {
			const parsed = JSON.parse(raw)
			if (Array.isArray(parsed)) {
				return { items: parsed.map((x) => (typeof x === "string" ? x : JSON.stringify(x))) }
			}
			const warning = `JSON array expected but got ${typeof parsed}; falling back to line split`
			console.warn(`parseItems: ${warning}`)
			return { items: lineItems(raw), warning }
		} catch {
			const warning = "JSON parse failed; falling back to line split"
			console.warn(`parseItems: ${warning}`)
			return { items: lineItems(raw), warning }
		}
	}
	return { items: lineItems(raw) }
}

function lineItems(raw: string): string[] {
	return raw.split("\n").map((s) => s.trim()).filter(Boolean)
}

function parseYesNoAnswer(raw: string): "true" | "false" {
	const normalized = raw.trim().toLowerCase()
	if (/^yes\b/.test(normalized)) return "true"
	if (/^no\b/.test(normalized)) return "false"
	if (/\byes\b/.test(normalized) && !/\bno\b/.test(normalized)) return "true"
	if (/\bno\b/.test(normalized) && !/\byes\b/.test(normalized)) return "false"
	throw new Error(`Condition answer must clearly start with yes or no. Received: ${raw.slice(0, 120)}`)
}

// ── Streaming LLM tool-call loop ──────────────────────────────────────────

type LLMChunk =
	| { kind: "token";       text: string }
	| { kind: "tool-call";   name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done";        result: string }

async function* streamWithTools(
	client: OpenAI,
	model: string,
	userContent: string,
	mcpHandles: MCPClientHandle[],
	opts?: { systemPrompt?: string; temperature?: number; signal?: AbortSignal; toolCtx?: ToolContext; logFn?: StepLogFn; workspace?: string; runMode?: RunMode }
): AsyncGenerator<LLMChunk> {
	const allTools = [...getBuiltinToolDefinitions(opts?.toolCtx), ...toOpenAITools(mcpHandles)]
	const workspace = opts?.workspace ?? WORKSPACE_DIR
	const datePrefix = `Today's date and time is ${new Date().toISOString()}.`
	const workspaceNote = `Your workspace is ${workspace}. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.`
	const baseSystem = `${datePrefix}\n${workspaceNote}\n${runModeInstruction(opts?.runMode ?? "balanced")}`
	const systemPrompt = opts?.systemPrompt ? `${baseSystem}\n\n${opts.systemPrompt}` : baseSystem
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system" as const, content: systemPrompt },
		{ role: "user", content: userContent },
	]

	const toolResultCache = new Map<string, string>()

	while (true) {
		const stream = await client.chat.completions.create({
			model,
			messages,
			tools: allTools.length > 0 ? allTools : undefined,
			temperature: opts?.temperature,
			stream: true,
		}, { signal: opts?.signal })

		let content = ""
		const toolCalls: Record<number, { id: string; name: string; arguments: string }> = {}

		for await (const chunk of stream) {
			const delta = chunk.choices[0]?.delta
			if (!delta) continue
			if (delta.content) {
				content += delta.content
				yield { kind: "token", text: delta.content }
			}
			if (delta.tool_calls) {
				for (const tc of delta.tool_calls) {
					if (!toolCalls[tc.index]) toolCalls[tc.index] = { id: "", name: "", arguments: "" }
					if (tc.id)                    toolCalls[tc.index].id        = tc.id
					if (tc.function?.name)        toolCalls[tc.index].name     += tc.function.name
					if (tc.function?.arguments)   toolCalls[tc.index].arguments += tc.function.arguments
				}
			}
		}

		const callList = Object.values(toolCalls)
		if (callList.length === 0 && content.includes("<tool_call>")) {
			const xmlCalls = extractXmlToolCalls(content)
			if (xmlCalls.length > 0) {
				content = stripXmlToolCalls(content)
				callList.push(...xmlCalls)
			}
		}
		if (callList.length === 0) {
			opts?.logFn?.("llm_response", undefined, content)
			yield { kind: "done", result: content }
			return
		}

		messages.push({
			role: "assistant",
			content: content || null,
			tool_calls: callList.map(tc => ({
				id: tc.id, type: "function" as const,
				function: { name: tc.name, arguments: tc.arguments },
			})),
		} as OpenAI.Chat.ChatCompletionMessageParam)

		for (const tc of callList) {
			let args: Record<string, unknown> = {}
			let argParseError: string | null = null
			try { args = JSON.parse(tc.arguments || "{}") } catch (e: any) { argParseError = e.message }
			// Expand @/ and ~/ in any string value before the tool sees it
			const resolvedArgs = expandPaths(args, workspace)
			const rawArgs = argParseError
				? `[raw — JSON parse failed: ${argParseError}]\n${tc.arguments}`
				: JSON.stringify(resolvedArgs, null, 2)
			yield { kind: "tool-call", name: tc.name, args: rawArgs }
			opts?.logFn?.("tool_call", tc.name, rawArgs)
			const cacheable = isToolCacheable(tc.name)
			const cacheKey = `${tc.name}\0${JSON.stringify(resolvedArgs)}`
			let toolResult: string
			const cached = cacheable ? toolResultCache.get(cacheKey) : undefined
			if (cached !== undefined) {
				toolResult = cached
				yield { kind: "tool-result", name: tc.name, result: `[deduplicated]\n${toolResult}` }
			} else {
				try {
					toolResult = (await callBuiltinTool(tc.name, resolvedArgs, opts?.toolCtx)) ?? (await callMCPTool(mcpHandles, tc.name, resolvedArgs))
				} catch (err: any) {
					toolResult = `Error running tool "${tc.name}": ${err.message}`
				}
				if (cacheable) toolResultCache.set(cacheKey, toolResult)
				yield { kind: "tool-result", name: tc.name, result: toolResult }
			}
			opts?.logFn?.("tool_result", tc.name, toolResult)
			messages.push({ role: "tool", tool_call_id: tc.id, content: toolResult })
		}
	}
}

const HR = "─".repeat(60)
const MAX_LOOP_SUMMARY_ITEMS = 20
const MAX_LOOP_SUMMARY_CHARS = 240
const MAX_STEP_TIMEOUT_SECONDS = 3600

class StepTimeoutError extends Error {
	constructor(readonly seconds: number) {
		super(`Step timed out after ${seconds}s`)
		this.name = "StepTimeoutError"
	}
}

function createStepControl(step: ExecutionStep, parentSignal?: AbortSignal): {
	signal?: AbortSignal
	wait<T>(promise: Promise<T>): Promise<T>
	suspend<T>(promise: Promise<T>): Promise<T>
	clear(): void
} {
	const seconds = Math.max(0, Math.min(MAX_STEP_TIMEOUT_SECONDS, Math.floor(step.timeout ?? 0)))
	if (seconds <= 0) {
		return {
			signal: parentSignal,
			wait: (promise) => promise,
			suspend: (promise) => promise,
			clear: () => {},
		}
	}

	const controller = new AbortController()
	const abortFromParent = () => controller.abort(parentSignal?.reason)
	if (parentSignal?.aborted) abortFromParent()
	else parentSignal?.addEventListener("abort", abortFromParent, { once: true })

	let timeout: ReturnType<typeof setTimeout> | undefined
	let timeoutStartedAt: number | null = null
	let remainingMs = seconds * 1000
	let timedOut = false
	let rejectTimeout: ((err: Error) => void) | null = null
	const timeoutPromise = new Promise<never>((_, reject) => {
		rejectTimeout = reject
	})
	timeoutPromise.catch(() => {})

	const pauseTimeout = () => {
		if (!timeout) return
		clearTimeout(timeout)
		timeout = undefined
		if (timeoutStartedAt !== null) {
			remainingMs -= Date.now() - timeoutStartedAt
			timeoutStartedAt = null
		}
	}

	const triggerTimeout = () => {
		if (timedOut) return
		timedOut = true
		const err = new StepTimeoutError(seconds)
		controller.abort(err)
		rejectTimeout?.(err)
	}

	const startTimeout = () => {
		if (timeout || timedOut || controller.signal.aborted) return
		if (remainingMs <= 0) {
			triggerTimeout()
			return
		}
		timeoutStartedAt = Date.now()
		timeout = setTimeout(triggerTimeout, remainingMs)
	}

	return {
		signal: controller.signal,
		wait: (promise) => {
			startTimeout()
			return Promise.race([promise, timeoutPromise])
		},
		suspend: (promise) => {
			pauseTimeout()
			return promise
		},
		clear: () => {
			pauseTimeout()
			parentSignal?.removeEventListener("abort", abortFromParent)
		},
	}
}

function agentWorkId(step: ExecutionStep, loopPath: string): string {
	return loopPath ? `${loopPath}/${step.id}` : step.id
}

// Helper: stream an LLM call and yield node:token events; returns the full result.
async function* yieldTokens(
	id: string,
	client: OpenAI,
	model: string,
	prompt: string,
	mcpHandles: MCPClientHandle[],
	opts?: { systemPrompt?: string; temperature?: number; signal?: AbortSignal; toolCtx?: ToolContext; logFn?: StepLogFn; workspace?: string; runMode?: RunMode }
): AsyncGenerator<ExecutionEvent, string> {
	const tok = (text: string) => ({ type: "node:token" as const, id, text })

	if (opts?.systemPrompt) {
		yield tok(`${HR}\n[SYSTEM]\n${opts.systemPrompt}\n`)
	}
	yield tok(`${HR}\n[PROMPT]\n${prompt}\n${HR}\n[RESPONSE]\n`)
	opts?.logFn?.("user_prompt", undefined, prompt)

	let result = ""
	let lastToolResult = ""
	let turn = 0
	for await (const chunk of streamWithTools(client, model, prompt, mcpHandles, opts)) {
		if (chunk.kind === "token") {
			yield tok(chunk.text)
		} else if (chunk.kind === "tool-call") {
			yield tok(`\n${HR}\n[TOOL CALL] ${chunk.name}\n${chunk.args}\n`)
		} else if (chunk.kind === "tool-result") {
			turn++
			lastToolResult = chunk.result
			yield tok(`${HR}\n[TOOL RESULT] ${chunk.name}\n${chunk.result}\n${HR}\n[RESPONSE ${turn}]\n`)
		} else {
			result = chunk.result
		}
	}
	yield tok(`\n${HR}\n`)
	return result.trim() ? result : lastToolResult
}


// ── JSON output repair ────────────────────────────────────────────────────

export function repairJson(raw: string): string {
	const stripped = raw
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<think>[\s\S]*$/gi, "")
		.trim()
	if (stripped === "") throw new Error("Step produced no output")
	// Extract the first balanced JSON block before jsonrepair. Without
	// this, prose around the JSON (which the LLM emits despite "Return
	// ONLY a JSON array" instructions) gets wrapped into a synthetic
	// outer array by jsonrepair, blowing up downstream loops.
	const extracted = extractJsonBlock(stripped)
	const repaired = jsonrepair(extracted)
	JSON.parse(repaired) // throws if still invalid after repair
	return repaired
}

export function formatLoopSummary(count: number, iterationOutputs: string[] = []): string {
	const header = `Completed ${count} iteration${count !== 1 ? "s" : ""}`
	if (iterationOutputs.length === 0) return header

	const lines = iterationOutputs.slice(0, MAX_LOOP_SUMMARY_ITEMS).map((output, idx) => {
		const text = output.replace(/\s+/g, " ").trim() || "(empty)"
		const clipped = text.length > MAX_LOOP_SUMMARY_CHARS ? `${text.slice(0, MAX_LOOP_SUMMARY_CHARS)}...` : text
		return `- ${idx}: ${clipped}`
	})
	if (iterationOutputs.length > MAX_LOOP_SUMMARY_ITEMS) {
		lines.push(`- ... ${iterationOutputs.length - MAX_LOOP_SUMMARY_ITEMS} more iteration output${iterationOutputs.length - MAX_LOOP_SUMMARY_ITEMS === 1 ? "" : "s"} omitted`)
	}
	return `${header}:\n${lines.join("\n")}`
}

// ── Parallel loop worker pool ─────────────────────────────────────────────

async function* runParallelLoop(
	items: string[],
	concurrency: number,
	runItem: (item: string, index: number) => AsyncGenerator<ExecutionEvent, string>,
	signal?: AbortSignal,
	describeError?: (index: number) => { id: string; label: string },
): AsyncGenerator<ExecutionEvent, string[]> {
	const results: string[] = new Array(items.length).fill("")
	const pending: ExecutionEvent[] = []
	let notify: (() => void) | null = null
	let remaining = items.length
	let nextIdx = 0

	const wake = () => { notify?.(); notify = null }

	const worker = async () => {
		while (!signal?.aborted) {
			const idx = nextIdx++
			if (idx >= items.length) break
			try {
				const gen = runItem(items[idx], idx)
				let r = await gen.next()
				while (!r.done) { pending.push(r.value); wake(); r = await gen.next() }
				results[idx] = r.value
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err)
				console.error(`runParallelLoop: iteration ${idx} threw unexpectedly:`, err)
				const target = describeError?.(idx) ?? { id: `iteration-${idx}`, label: `Iteration ${idx + 1}` }
				pending.push({ type: "node:error", id: target.id, label: target.label, error: message })
				results[idx] = `Error: ${message}`
			}
			remaining--
			wake()
			if (signal?.aborted) break
		}
	}

	const workerCount = Math.min(concurrency, items.length)
	const workerPromises = Array.from({ length: workerCount }, () => worker())

	while (remaining > 0 || pending.length > 0) {
		while (pending.length > 0) yield pending.shift()!
		if (remaining > 0) await new Promise<void>(res => { notify = res })
	}
	while (pending.length > 0) yield pending.shift()!

	await Promise.all(workerPromises)
	return results
}

// ── Recursive step executor ───────────────────────────────────────────────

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
	resolver?: PipelineExecutionResolver,
	agentWorkOwned = false,
): AsyncGenerator<ExecutionEvent, string> {
	let lastOutput = ""
	let activeSignal = signal
	let agentWorkDepth = 0

	// Function declarations are hoisted within the scope so subagents and
	// pipeline calls can reference each other freely.

	async function agentRunner(prompt: string, opts?: AgentRunOpts): Promise<string> {
		let systemPrompt = opts?.systemPrompt
		let temperature: number | undefined
		if (opts?.agent) {
			const resolved = await resolveAgent(opts.agent)
			if (!resolved) throw new Error(`Agent "${opts.agent}" not found`)
			systemPrompt = resolved.systemPrompt
			temperature = resolved.temperature
		}
		const subCtx: ToolContext = { agentRunner, pipelineRunner, pipelineEnqueuer }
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

	async function pipelineRunner(nameOrSlug: string, inputs?: Record<string, string>): Promise<string> {
		const subPipeline = await resolver?.resolvePipeline(nameOrSlug)
		if (!subPipeline) throw new Error(`Pipeline "${nameOrSlug}" not found`)
		const subOutputs = new Map<string, string>(Object.entries(inputs ?? {}))
		const errors: string[] = []
		const runnerSignal = activeSignal ?? signal
		const gen = executeSteps(
			subPipeline.steps,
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
		if (errors.length > 0) throw new Error(`Sub-pipeline "${nameOrSlug}" failed:\n${errors.join("\n")}`)
		return r.value
	}

	async function pipelineEnqueuer(nameOrSlug: string, opts?: PipelineEnqueueOpts): Promise<string> {
		if (!resolver) throw new Error("Pipeline enqueue is not available in this context")
		const item = await resolver.enqueuePipeline(nameOrSlug, opts)
		return JSON.stringify({
			id: item.id,
			status: item.status,
			pipelineId: item.pipelineId,
			scheduleId: item.scheduleId,
			title: item.title,
			dedupeKey: item.dedupeKey,
		})
	}

	for (const step of steps) {
		if (signal?.aborted) return lastOutput

		const stepLog = logger?.log.bind(logger)

		yield { type: "node:start", id: step.id, label: step.label }
		stepLog?.({ eventType: "step_start", stepId: step.id, stepLabel: step.label, loopPath })

		const stepLogFn: StepLogFn = (eventType, toolName, content) =>
			stepLog?.({ eventType, stepId: step.id, stepLabel: step.label, loopPath, toolName, content })

		let stepErrored = false
		const stepControl = createStepControl(step, signal)
		const stepSignal = stepControl.signal
		activeSignal = stepSignal

		const acquireAgentWork = async () => {
			if (agentWorkOwned || agentWorkDepth > 0) return () => {}
			const release = await stepControl.suspend(beginAgentWorkWhenIdle("pipeline", agentWorkId(step, loopPath), { signal: stepSignal }))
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
				yield { type: "node:waiting", id: step.id, label: step.label, reason: "agent_idle" }
				stepLog?.({ eventType: "agent_wait", stepId: step.id, stepLabel: step.label, loopPath, content: "Waiting for agent idle before LLM work." })
			}
			const releaseAgentWork = await acquireAgentWork()
			try {
				const gen = create()
				let r = await stepControl.wait(gen.next())
				while (!r.done) { yield r.value; r = await stepControl.wait(gen.next()) }
				return r.value
			} finally {
				releaseAgentWork()
			}
		}

		try {
			if (step.type === "prompt") {
				const toolCtx: ToolContext = { agentRunner, pipelineRunner, pipelineEnqueuer }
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
				yield { type: "node:complete", id: step.id, label: step.label, output }

			} else if (step.type === "condition") {
				const q = substitute(step.config.question, outputs, itemStack)
				const prompt = lastOutput
					? `Context:\n---\n${lastOutput}\n---\n\nAnswer with a single word, yes or no: ${q}`
					: `Answer with a single word, yes or no: ${q}`
				const gen = consumeAgentTokens(() => yieldTokens(step.id, client, model, prompt, mcpHandles, { signal: stepSignal, toolCtx: { agentRunner, pipelineRunner, pipelineEnqueuer }, logFn: stepLogFn, workspace, runMode }))
				let r = await stepControl.wait(gen.next())
				while (!r.done) { yield r.value; r = await stepControl.wait(gen.next()) }
				const branch = parseYesNoAnswer(r.value)
				const answer = branch === "true" ? "yes" : "no"
				outputs.set(step.id, answer)
				lastOutput = answer
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: answer })
				yield { type: "node:complete", id: step.id, label: step.label, output: answer }

				const branchSteps = branch === "true" ? step.yes : step.no
				const branchGen = executeSteps(branchSteps, outputs, itemStack, client, model, mcpHandles, stepSignal, loopPath, logger, workspace, runMode, resolver, agentWorkOwned)
				let br = await stepControl.wait(branchGen.next())
				while (!br.done) { yield br.value; br = await stepControl.wait(branchGen.next()) }
				if (br.value) lastOutput = br.value

			} else if (step.type === "shell") {
				const command = expandPath(substitute(step.config.command, outputs, itemStack), workspace)
				const cwd = step.config.cwd ? expandPath(substitute(step.config.cwd, outputs, itemStack), workspace) : undefined
				yield { type: "node:token", id: step.id, text: `${HR}\n[SHELL]\n$ ${command}\n${cwd ? `(cwd: ${cwd})\n` : ""}${HR}\n` }
				stepLogFn("shell_command", undefined, command + (cwd ? `\n(cwd: ${cwd})` : ""))
				const { stdout, stderr, exitCode } = await stepControl.wait(runShell(command, cwd, step.config.timeout))
				const parts: string[] = []
				if (stdout.trim()) parts.push(stdout.trim())
				if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`)
				if (exitCode !== null && exitCode !== 0) parts.push(`[exit ${exitCode}]`)
				const output = parts.join("\n") || "(no output)"
				yield { type: "node:token", id: step.id, text: `${output}\n${HR}\n` }
				stepLogFn("shell_result", undefined, output)
				if (exitCode !== null && exitCode !== 0) {
					throw new Error(`Shell command exited with code ${exitCode}`)
				}
				outputs.set(step.id, output)
				lastOutput = output
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: output })
				yield { type: "node:complete", id: step.id, label: step.label, output }

			} else if (step.type === "magi") {
				const agent = await stepControl.wait(resolveAgent("magi"))
				if (!agent) throw new Error("MAGI agent not found — check agents/magi.md")
				const toolCtx: ToolContext = { agentRunner, pipelineRunner, pipelineEnqueuer }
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
				yield { type: "magi:output", id: step.id, label: step.label, output }
				yield { type: "node:complete", id: step.id, label: step.label, output }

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
					while (!r.done) { yield r.value; r = await stepControl.wait(gen.next()) }
					const lastBodyOutput = r.value

					// Carry body outputs forward so next iteration can see them
					for (const [k, v] of bodyOutputs) iterOutputs.set(k, v)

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

				const result = approved ? "approved" : `not approved after ${maxIter} iterations`
				outputs.set(step.id, result)
				lastOutput = result
				stepLog?.({ eventType: "step_end", stepId: step.id, stepLabel: step.label, loopPath, content: result })
				yield {
					type: "node:complete",
					id: step.id,
					label: step.label,
					output: approved ? "Approved" : `Not approved after ${maxIter} iterations — skipping`,
				}

			} else {
				// loop
				const loopStep = step as Extract<ExecutionStep, { type: "loop" }>
				const sourceOutput = outputs.get(loopStep.config.stepId) ?? ""
				const parsedItems = parseItems(sourceOutput, loopStep.config.parseAs)
				const items = parsedItems.items
				if (parsedItems.warning) {
					yield { type: "node:warn", id: loopStep.id, label: loopStep.label, warning: parsedItems.warning }
				}
				const concurrency = Math.max(1, loopStep.config.concurrency ?? 1)
				let iterationOutputs: string[]

				if (concurrency === 1) {
					iterationOutputs = []
					for (let idx = 0; idx < items.length; idx++) {
						if (stepSignal?.aborted) break
						const iterPath = loopPath ? `${loopPath}/${loopStep.id}[${idx}]` : `${loopStep.id}[${idx}]`
						const iterOutputs = new Map(outputs)
						const innerStack = [items[idx], ...itemStack]
						const gen = executeSteps(loopStep.body, iterOutputs, innerStack, client, model, mcpHandles, stepSignal, iterPath, logger, workspace, runMode, resolver, agentWorkOwned)
						let r = await stepControl.wait(gen.next())
						while (!r.done) { yield r.value; r = await stepControl.wait(gen.next()) }
						iterationOutputs.push(r.value)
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
						(idx) => ({ id: loopStep.id, label: `${loopStep.label} [${idx}]` }),
					)
					let r = await stepControl.wait(parallelGen.next())
					while (!r.done) { yield r.value; r = await stepControl.wait(parallelGen.next()) }
					iterationOutputs = r.value
				}

				// Keep a bounded fan-in summary so downstream steps can reason about
				// loop results without inheriting the full per-iteration context.
				const summary = formatLoopSummary(items.length, iterationOutputs)
				outputs.set(loopStep.id, summary)
				lastOutput = summary
				stepLog?.({ eventType: "step_end", stepId: loopStep.id, stepLabel: loopStep.label, loopPath })
				yield {
					type: "node:complete",
					id: loopStep.id,
					label: loopStep.label,
					output: summary,
				}
			}

		} catch (err: any) {
			if (signal?.aborted) return lastOutput
			stepLog?.({ eventType: "step_error", stepId: step.id, stepLabel: step.label, loopPath, content: err.message })
			yield { type: "node:error", id: step.id, label: step.label, error: err.message }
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
	resolver?: PipelineExecutionResolver,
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
