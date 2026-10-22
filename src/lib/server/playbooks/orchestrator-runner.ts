import { resolveReasoningEffort } from "@clara/shared"
import { createAgentToolContext } from "./agent-tool-context"
import { toolResultToText } from "../tools/types"
import { readFileSync, readdirSync, statSync, rmSync } from "node:fs"
import { basename, join } from "node:path"
import { createRequire } from "node:module"
import type OpenAI from "openai"
import type { ExecutionEvent } from "./execution-types"
import type { StepLogFn } from "../observability/run-logs"
import type { ToolPermissionScope } from "../tools/permissions"
import type { ToolContext } from "../tools/registry"
import type { MCPClientHandle } from "../integrations/mcp"
import type { StepControl } from "./step-control"
import { yieldTokens } from "./llm-tokens"
import { normalizeJsonOutput } from "./step-output"
import { runShell } from "../integrations/shell"
import { callBuiltinTool } from "../tools/registry"
import { callMCPTool, getResolvedMcpTools } from "../integrations/mcp"
import { assertToolAllowed } from "../tools/permissions"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import { currentUserId } from "../core/users"
import type { Settings } from "$lib/types/settings"
import type { ToolResult } from "../tools/types"
import { encodePlaybookResult } from "./result"
import { executionResources } from "../tools/execution-policy"

/**
 * Thrown by the orchestrator's `process.exit()` shim to unwind the script.
 * Exit code 0 is a graceful completion; any other code is an error.
 */
class OrchestratorExit extends Error {
	constructor(public readonly code: number) {
		super(`Orchestrator exited with code ${code}`)
		this.name = "OrchestratorExit"
	}
}

/**
 * Shell-escape a string using POSIX single-quote escaping.
 * Wraps the value in single quotes, with any internal single quotes
 * handled via the '\'' pattern (close, escaped quote, reopen).
 */
function shellEscape(s: string): string {
	return "'" + s.replace(/'/g, "'\\''") + "'"
}

/** Derive an abort signal that fires when the parent aborts OR a timeout elapses. */
function deriveSignal(
	parent: AbortSignal | undefined,
	timeoutSeconds: number | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
	if (!timeoutSeconds || timeoutSeconds <= 0)
		return {
			signal: parent,
			cleanup: () => {
				/* no timeout was set, so there is nothing to tear down */
			},
		}
	const controller = new AbortController()
	const onAbort = () => controller.abort(parent?.reason)
	if (parent?.aborted) controller.abort(parent.reason)
	else parent?.addEventListener("abort", onAbort, { once: true })
	const timer = setTimeout(
		() => controller.abort(new Error(`call timed out after ${timeoutSeconds}s`)),
		timeoutSeconds * 1000,
	)
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer)
			parent?.removeEventListener("abort", onAbort)
		},
	}
}

interface PromptOptions {
	useTools?: boolean
	reasoningEffort?: string
	outputType?: "text" | "json"
	context?: Record<string, unknown>
	timeoutSeconds?: number
}

interface OrchestratorContext {
	runPlaybook: (id: string, inputs?: Record<string, unknown>) => Promise<string>
	toolResult: (name: string, args?: Record<string, unknown>, options?: { durable?: boolean }) => Promise<ToolResult>
	finish: (result: ToolResult) => Promise<void>
	prompt: (file: string, options?: PromptOptions) => Promise<string>
	run: (
		file: string,
		options?: { env?: Record<string, string>; timeoutSeconds?: number; cwd?: string },
	) => Promise<string>
	tool: (name: string, args?: Record<string, unknown>, options?: { timeoutSeconds?: number }) => Promise<string>
	magi: (
		file: string,
		options?: Pick<PromptOptions, "context" | "timeoutSeconds" | "reasoningEffort">,
	) => Promise<string>
	playbook: { id: string; dir: string; cwd: string; runId?: string }
}

/**
 * Per-call output cache for resumable orchestrators. Keys are stable, sequential
 * call ids (call:0, call:1, …); values are the call's output. Present only when
 * the run is durable — a crashed run replays cached calls instead of re-running them.
 */
export interface OrchestratorCheckpoint {
	get(callKey: string): string | undefined
	set(callKey: string, output: string): Promise<void>
}

/** Checkpoints older than this are treated as abandoned (crashed, never resumed). */
const CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Sweep abandoned orchestrator checkpoint files from a playbook's `.work` dir — those
 * left by runs that crashed and were never resumed. The current run's file
 * (keepRunId) and any younger than the TTL are kept; only clearly-stale ones are
 * removed. Best-effort: never throws.
 */
export function pruneOrchestratorCheckpoints(workDir: string, keepRunId: string): void {
	let entries: string[]
	try {
		entries = readdirSync(workDir)
	} catch {
		return // .work doesn't exist yet — nothing to prune
	}
	const keepName = `orchestrator.${keepRunId}.json`
	const cutoff = Date.now() - CHECKPOINT_TTL_MS
	for (const name of entries) {
		if (name === keepName) continue
		if (!name.startsWith("orchestrator.") || !name.endsWith(".json")) continue
		const full = join(workDir, name)
		try {
			if (statSync(full).mtimeMs < cutoff) rmSync(full, { force: true })
		} catch {
			// ignore — file vanished or unreadable
		}
	}
}

export interface OrchestratorRuntime {
	settings?: Settings
	playbookStack?: string[]
	/** Playbook definition directory — where playbook.js and its step files live. */
	playbookDir: string
	/** Runtime working/artifacts directory — used as the shell cwd and prompt playbookCwd. */
	workDir: string
	/** Global workspace root. */
	workspace: string
	playbookId: string
	/** Stable durable invocation ID, reused when this run resumes. */
	runId?: string
	reasoningEffort?: string | null
	toolPermissionScope: ToolPermissionScope
	toolContext: ToolContext
	mcpHandles: MCPClientHandle[]
	client: OpenAI
	model: string
	signal?: AbortSignal
	stepControl: StepControl
	stepId: string
	stepLabel: string
	loopPath: string
	logFn: StepLogFn
	initialOutputs?: Record<string, string>
	checkpoint?: OrchestratorCheckpoint
}

/**
 * An async queue that lets helper functions push events
 * that the runner generator drains and yields in real time.
 */
class EventQueue {
	private queue: ExecutionEvent[] = []
	private notifiers: (() => void)[] = []

	push(event: ExecutionEvent): void {
		this.queue.push(event)
		const notifiers = this.notifiers.splice(0)
		for (const n of notifiers) n()
	}

	async drain(): Promise<ExecutionEvent | null> {
		if (this.queue.length > 0) return this.queue.shift() ?? null
		return new Promise<ExecutionEvent | null>((resolve) => {
			this.notifiers.push(() => {
				if (this.queue.length > 0) resolve(this.queue.shift() ?? null)
				else resolve(null)
			})
		})
	}
}

export async function* runOrchestrator(
	scriptPath: string,
	runtime: OrchestratorRuntime,
): AsyncGenerator<ExecutionEvent, string> {
	const {
		playbookDir,
		workDir,
		workspace,
		playbookId,
		runId,
		reasoningEffort,
		toolPermissionScope,
		toolContext,
		mcpHandles,
		client,
		model,
		signal,
		stepControl,
		logFn,
		initialOutputs,
		checkpoint,
	} = runtime

	const source = readFileSync(scriptPath, "utf8")
	const require = createRequire(scriptPath)

	const eventQueue = new EventQueue()
	let lastOutput = ""

	// Shared, mutable env: the orchestrator's process.env and the env handed to run()
	// scripts are the SAME object, so a playbook can set process.env.FOO before run(...).
	const orchestratorEnv: Record<string, string> = {}
	for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") orchestratorEnv[k] = v
	Object.assign(orchestratorEnv, initialOutputs ?? {})

	async function executePrompt(
		file: string,
		options?: PromptOptions & { systemPrompt?: string; temperature?: number },
	): Promise<string> {
		const promptPath = file.startsWith("/") ? file : join(playbookDir, file)
		let promptContent = readFileSync(promptPath, "utf8")
		const stepName = basename(file, ".md")

		if (options?.context) {
			for (const [key, value] of Object.entries(options.context)) {
				const placeholder = `{{${key}}}`
				const replacement = typeof value === "string" ? value : JSON.stringify(value)
				promptContent = promptContent.split(placeholder).join(replacement)
			}
		}

		logFn("orchestrator_prompt", undefined, `Prompt: ${stepName} (${file})`)

		const { signal: callSignal, cleanup } = deriveSignal(signal, options?.timeoutSeconds)
		try {
			const promptReasoningEffort =
				options?.reasoningEffort === undefined
					? reasoningEffort
					: resolveReasoningEffort(runtime.settings ?? {}, options.reasoningEffort)
			const promptToolContext =
				options?.reasoningEffort === undefined
					? toolContext
					: createAgentToolContext({
							client,
							model,
							mcpHandles,
							workspace,
							playbookId,
							playbookCwd: workDir,
							playbookCwdResolver: () => workDir,
							reasoningEffort: promptReasoningEffort,
							reasoningSettings: runtime.settings,
							toolPermissionScope,
							skills: toolContext.skills,
							signal: () => callSignal,
						})
			const gen = yieldTokens(stepName, client, model, promptContent, mcpHandles, {
				useTools: options?.useTools,
				signal: callSignal,
				toolCtx: promptToolContext,
				toolPermissionScope,
				logFn,
				workspace,
				playbookId,
				playbookCwd: workDir,
				playbookCwdResolver: () => workDir,
				reasoningEffort: promptReasoningEffort,
				...(options?.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
				...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
			})
			let r = await stepControl.wait(gen.next())
			while (!r.done) {
				eventQueue.push(r.value)
				r = await stepControl.wait(gen.next())
			}
			let output = r.value
			if (!output.trim()) throw new Error(`Prompt "${file}" produced no output`)
			if (options?.outputType === "json") output = normalizeJsonOutput(output)
			return output
		} finally {
			cleanup()
		}
	}

	async function executeRun(
		file: string,
		options?: { env?: Record<string, string>; timeoutSeconds?: number; cwd?: string },
	): Promise<string> {
		const scriptFile = file.startsWith("/") ? file : join(playbookDir, file)
		const ext = file.split(".").pop()?.toLowerCase()
		const interp = ext === "js" || ext === "mjs" ? "node" : ext === "py" ? "python" : ext === "sh" ? "sh" : "node"
		const cmd = `${interp} ${shellEscape(scriptFile)}`
		logFn("orchestrator_run", undefined, `Running: ${cmd}`)
		// Start from the shared orchestrator env (so process.env edits propagate), then
		// layer the Clara vars and any per-call overrides on top.
		const env = {
			...orchestratorEnv,
			CLARA_USER_ID: currentUserId(),
			CLARA_DATA_DIR: CLARA_DIR,
			CLARA_APP_ROOT: appRoot(),
			...(options?.env ?? {}),
		}
		// cwd defaults to the working/artifacts dir; a script can opt into another (e.g. repo root).
		const cwd = options?.cwd
			? options.cwd.startsWith("/")
				? options.cwd
				: join(playbookDir, options.cwd)
			: workDir
		const result = await stepControl.wait(runShell(cmd, cwd, options?.timeoutSeconds, env))
		if (result.exitCode !== 0) {
			throw new Error(`Script "${file}" exited with code ${result.exitCode}: ${result.stderr}`)
		}
		return result.stdout
	}

	async function executeTool(
		name: string,
		args?: Record<string, unknown>,
		options?: { timeoutSeconds?: number },
	): Promise<string> {
		logFn("orchestrator_tool", name, JSON.stringify(args ?? {}, null, 2))
		assertToolAllowed(toolPermissionScope, name)

		const timeoutSeconds = options?.timeoutSeconds
		const withTimeout = <T>(p: Promise<T>): Promise<T> => {
			if (!timeoutSeconds || timeoutSeconds <= 0) return stepControl.wait(p)
			return stepControl.wait(
				Promise.race([
					p,
					new Promise<T>((_, reject) =>
						setTimeout(
							() => reject(new Error(`Tool "${name}" timed out after ${timeoutSeconds}s`)),
							timeoutSeconds * 1000,
						),
					),
				]),
			)
		}

		const builtinResult = await withTimeout(callBuiltinTool(name, args ?? {}, toolContext))
		if (builtinResult !== null) return toolResultToText(builtinResult)

		const tools = getResolvedMcpTools(mcpHandles)
		const matches = tools.filter((tool) => tool.name === name || tool.rawToolName === name)
		if (matches.length !== 1) throw new Error(`Tool "${name}" ${matches.length ? "is ambiguous" : "not found"}`)
		assertToolAllowed(toolPermissionScope, matches[0].name)
		return toolResultToText(await withTimeout(callMCPTool(mcpHandles, matches[0].name, args ?? {})))
	}

	async function executeMagi(
		file: string,
		options?: Pick<PromptOptions, "context" | "timeoutSeconds" | "reasoningEffort">,
	): Promise<string> {
		const { resolveAgent } = await import("../instructions/agents")
		const agent = await stepControl.wait(resolveAgent("magi"))
		if (!agent) throw new Error("MAGI agent not found")
		return executePrompt(file, {
			systemPrompt: agent.systemPrompt || undefined,
			temperature: agent.temperature,
			reasoningEffort: options?.reasoningEffort,
			context: options?.context,
			timeoutSeconds: options?.timeoutSeconds,
		})
	}

	// Each prompt/run/tool/magi call gets a stable sequential id. On a resumed run the
	// checkpoint replays completed calls (skipping LLM work and side effects) and only
	// the first not-yet-cached call onward re-executes. Requires deterministic call
	// ordering (await calls in sequence) — the standard durable-execution constraint.
	let callIndex = 0
	async function checkpointed(
		kind: string,
		label: string,
		exec: (callKey: string) => Promise<string>,
	): Promise<string> {
		const callKey = `call:${callIndex++}`
		const cached = checkpoint?.get(callKey)
		if (cached !== undefined) {
			logFn("orchestrator_replay", undefined, `Replaying cached ${kind} ${label} (${callKey})`)
			lastOutput = cached
			return cached
		}
		const output = await exec(callKey)
		await checkpoint?.set(callKey, output)
		lastOutput = output
		return output
	}

	const ctx: OrchestratorContext = {
		runPlaybook: (id, inputs) =>
			checkpointed("playbook", id, async (callKey) => {
				assertToolAllowed(toolPermissionScope, "run_playbook")
				if (!runId || !runtime.settings) throw new Error("Nested playbooks require a durable run and settings")
				const { runNestedPlaybook } = await import("./nested-playbook")
				return runNestedPlaybook({
					parentRunId: runId,
					toolPermissionScope,
					callId: `${runtime.loopPath}/${runtime.stepId}/${callKey}`,
					playbookId: id,
					inputs,
					settings: runtime.settings,
					reasoningEffort,
					stack: runtime.playbookStack ?? [playbookId],
					signal,
					onEvent: (event) => eventQueue.push(event),
				})
			}),
		toolResult: async (name, args = {}, options) =>
			JSON.parse(
				await checkpointed("tool-result", name, async (callKey) => {
					assertToolAllowed(toolPermissionScope, name)
					logFn("orchestrator_tool", name, JSON.stringify(args))
					const execute = async (callSignal?: AbortSignal, parentJobId?: string) => {
						const result = await callBuiltinTool(name, args, {
							...toolContext,
							signal: callSignal ?? signal,
							parentJobId,
						})
						if (!result || typeof result === "string")
							throw new Error(`Tool "${name}" does not return a structured result`)
						return result
					}
					let result: ToolResult
					if (options?.durable) {
						if (!runId) throw new Error("Durable tools require a durable playbook run")
						const { dispatchToolJob } = await import("../tools/jobs/service")
						result = await stepControl.wait(
							dispatchToolJob({
								name,
								args,
								callId: `${runtime.loopPath}/${runtime.stepId}/${callKey}`,
								mode: "wait",
								owner: {
									userId: currentUserId(),
									runId,
									profile: toolPermissionScope.profile,
									sessionId: toolPermissionScope.sessionId,
									workspace,
								},
								resources: executionResources(name, args, currentUserId()),
								dependencies: [],
								signal,
							}),
						)
					} else result = await stepControl.wait(execute())
					return JSON.stringify(result)
				}),
			) as ToolResult,
		finish: async (result) => {
			if (!result.ok) throw new Error(result.text)
			await checkpointed("result", "final", () => Promise.resolve(encodePlaybookResult(result)))
		},
		prompt: (file, options) => checkpointed("prompt", file, () => executePrompt(file, options)),
		run: (file, options) => checkpointed("run", file, () => executeRun(file, options)),
		tool: (name, args, options) => checkpointed("tool", name, () => executeTool(name, args, options)),
		magi: (file, options) => checkpointed("magi", file, () => executeMagi(file, options)),
		playbook: { id: playbookId, dir: playbookDir, cwd: workDir, runId },
	}

	// A fresh vm context has no working `console` (output is silently dropped), so route
	// console.* through logFn to keep orchestrator status messages visible in the run log.
	const formatArg = (a: unknown): string => {
		if (typeof a === "string") return a
		try {
			return JSON.stringify(a)
		} catch {
			return String(a)
		}
	}
	const consoleLog = (...args: unknown[]): void => logFn("orchestrator_log", undefined, args.map(formatArg).join(" "))
	const sandboxConsole = { log: consoleLog, info: consoleLog, warn: consoleLog, error: consoleLog, debug: consoleLog }

	// Inherit the real process (argv, cwd, platform, …) but shadow env with the shared,
	// mutable object and make exit() unwind the script instead of killing the server.
	const sandboxProcess = Object.create(process) as NodeJS.Process
	sandboxProcess.env = orchestratorEnv
	sandboxProcess.exit = (code?: number): never => {
		throw new OrchestratorExit(code ?? 0)
	}

	const moduleObj: { exports: Record<string, unknown> } = { exports: {} }

	// Run via runInThisContext so the script sees the real Node environment (fetch,
	// setTimeout, Buffer, URL, …) with no curated allowlist. The few values we override
	// (require/module/console/process) are injected as parameters that shadow the globals.
	const paramNames = [
		"require",
		"module",
		"exports",
		"__filename",
		"__dirname",
		"console",
		"process",
		"prompt",
		"run",
		"tool",
		"magi",
		"playbook",
		"runPlaybook",
		"toolResult",
		"finish",
	] as const
	const wrapped = `(async function (${paramNames.join(", ")}) {\n${source}\n})`

	let exitError: Error | null = null
	const vmPromise = (async () => {
		const { runInThisContext } = await import("node:vm")
		try {
			// lineOffset -1 maps the wrapper's body lines back onto the source for stack traces.
			const fn = runInThisContext(wrapped, { filename: scriptPath, lineOffset: -1 }) as (
				...args: unknown[]
			) => Promise<unknown>
			await fn(
				require,
				moduleObj,
				moduleObj.exports,
				scriptPath,
				playbookDir,
				sandboxConsole,
				sandboxProcess,
				ctx.prompt,
				ctx.run,
				ctx.tool,
				ctx.magi,
				ctx.playbook,
				ctx.runPlaybook,
				ctx.toolResult,
				ctx.finish,
			)
		} catch (err) {
			// A graceful process.exit(0) unwinds via OrchestratorExit — not an error.
			if (err instanceof OrchestratorExit) {
				if (err.code !== 0) exitError = err
			} else {
				throw err
			}
		} finally {
			eventQueue.push({ type: "done" })
		}
	})()

	// Drain events in real time until the script finishes.
	let done = false
	while (!done) {
		const event = await eventQueue.drain()
		if (event === null) continue
		if (event.type === "done") {
			done = true
			continue
		}
		yield event
	}

	// Wait for the script to fully settle (re-throws if it errored).
	await vmPromise
	if (exitError) {
		// Re-bind through a typed const: `exitError` is closure-mutated above, so TS
		// won't carry its non-null narrowing here on its own.
		const settledError: Error = exitError
		throw settledError
	}

	return lastOutput
}
