import { createHash } from "node:crypto"
import type { ModelClient } from "../llm/native-request"
import { resolveReasoningEffort } from "@clara/shared"
import { createAgentToolContext } from "./agent-tool-context"
import { toolResultToText } from "../tools/types"
import { readFileSync, readdirSync, statSync, rmSync } from "node:fs"
import { basename, join } from "node:path"
import { createRequire } from "node:module"
import type { ExecutionEvent } from "./execution-types"
import type { ToolPermissionScope } from "../tools/permissions"
import type { ToolContext } from "../tools/registry"
import type { MCPClientHandle } from "../integrations/mcp"
import type { StepControl } from "./step-control"
import { yieldTokens } from "./llm-tokens"
import { normalizeJsonOutput } from "./step-output"
import { runShell } from "../integrations/shell"
import { shellQuote } from "../tools/shell"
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
import { interpretationCall } from "./interpretation-engine.ts"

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
	videoSource: (path: string) => Promise<{ asset_id: string; tool?: string; styles: unknown } | null>
	renderVideo: (args: Record<string, unknown>) => Promise<ToolResult>
	imageSource: (
		path: string,
	) => Promise<{ path: string; width: number; height: number; nsfw: boolean; sha256: string }>
	renderImage: (args: Record<string, unknown>) => Promise<ToolResult>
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
	delete(callKey: string): Promise<void>
}

/** Checkpoints older than this are treated as abandoned (crashed, never resumed). */
const CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Sweep abandoned orchestrator checkpoint files from a playbook's `.work` dir — those
 * left by runs that crashed and were never resumed. The current run's file
 * (keepRunId) and any younger than the TTL are kept; only clearly-stale ones are
 * removed. Best-effort: never throws.
 */
export function orchestratorCheckpointName(runId: string, stepId: string, loopPath: string): string {
	const scope = createHash("sha256")
		.update(JSON.stringify([loopPath, stepId]))
		.digest("hex")
	return `orchestrator.${runId}.${scope}.json`
}

export function pruneOrchestratorCheckpoints(workDir: string, keepRunId: string): void {
	let entries: string[]
	try {
		entries = readdirSync(workDir)
	} catch {
		return // .work doesn't exist yet — nothing to prune
	}
	const keepPrefix = `orchestrator.${keepRunId}.`
	const cutoff = Date.now() - CHECKPOINT_TTL_MS
	for (const name of entries) {
		if (name.startsWith(keepPrefix)) continue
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
	client: ModelClient
	model: string
	signal?: AbortSignal
	stepControl: StepControl
	stepId: string
	stepLabel: string
	loopPath: string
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

	function readPrompt(file: string, context?: Record<string, unknown>): string {
		const content = readFileSync(file.startsWith("/") ? file : join(playbookDir, file), "utf8")
		if (!context || Object.keys(context).length === 0) return content
		return interpretationCall<string>("prompt-context", [
			content,
			Object.entries(context).map(([key, value]) => [
				key,
				typeof value === "string" ? value : JSON.stringify(value),
			]),
		])
	}

	async function executePrompt(
		file: string,
		options?: PromptOptions & { systemPrompt?: string; temperature?: number },
	): Promise<string> {
		const promptContent = readPrompt(file, options?.context)
		const stepName = basename(file, ".md")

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
		const cmd = `${interp} ${shellQuote(scriptFile)}`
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
		const running = runShell(cmd, cwd, options?.timeoutSeconds, env, signal)
		const result = await stepControl.wait(running).catch(async (error) => {
			await running.catch(() => undefined)
			throw error
		})
		if (result.exitCode !== 0) {
			throw new Error(`Script "${file}" exited with code ${result.exitCode}: ${result.stderr}`)
		}
		return result.stdout
	}

	async function executeTool(
		name: string,
		args?: Record<string, unknown>,
		options?: { timeoutSeconds?: number },
		callKey?: string,
	): Promise<string> {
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

		const builtinResult = await withTimeout(
			callBuiltinTool(name, args ?? {}, {
				...toolContext,
				invocationId: `${runId}:${runtime.loopPath}/${runtime.stepId}/${callKey}`,
			}),
		)
		if (builtinResult !== null) return toolResultToText(builtinResult)

		const tools = getResolvedMcpTools(mcpHandles)
		const matches = tools.filter((tool) => tool.name === name || tool.rawToolName === name)
		if (matches.length !== 1) throw new Error(`Tool "${name}" ${matches.length ? "is ambiguous" : "not found"}`)
		assertToolAllowed(toolPermissionScope, matches[0].name)
		return toolResultToText(
			await withTimeout(
				callMCPTool(
					mcpHandles,
					matches[0].name,
					args ?? {},
					toolContext.signal ?? signal,
					`${runId}:${runtime.loopPath}/${runtime.stepId}/${callKey}`,
				),
			),
		)
	}

	async function executeMagi(
		file: string,
		options?: Pick<PromptOptions, "context" | "timeoutSeconds" | "reasoningEffort">,
	): Promise<string> {
		const { signal: callSignal, cleanup } = deriveSignal(signal, options?.timeoutSeconds)
		try {
			return await stepControl.wait(
				toolContext.agentRunner!(readPrompt(file, options?.context), {
					agent: "magi",
					signal: callSignal,
					reasoningEffort: options?.reasoningEffort ?? reasoningEffort ?? undefined,
				}),
			)
		} finally {
			cleanup()
		}
	}

	// Each prompt/run/tool/magi call gets a stable sequential id. On a resumed run the
	// checkpoint replays completed calls (skipping LLM work and side effects) and only
	// later calls execute unless a shell result is uncertain. Requires deterministic
	// call ordering (await calls in sequence).
	let callIndex = 0
	async function checkpointed(
		kind: string,
		label: string,
		exec: (callKey: string) => Promise<string>,
	): Promise<string> {
		const callKey = `call:${callIndex++}`
		const cached = checkpoint?.get(callKey)
		if (cached !== undefined) {
			lastOutput = cached
			return cached
		}
		const pendingKey = `${callKey}:run`
		if (kind === "run") {
			if (checkpoint?.get(pendingKey))
				throw Object.assign(
					new Error(
						`Shell call ${callKey} has an uncertain result; it was not repeated. Inspect the retained run before resuming.`,
					),
					{ outcomeUnknown: true },
				)
			await checkpoint?.set(pendingKey, "started")
		}
		let output: string
		try {
			output = await exec(callKey)
		} catch (error) {
			if (
				kind === "run" &&
				!signal?.aborted &&
				!(error instanceof Error && (error as Error & { outcomeUnknown?: boolean }).outcomeUnknown)
			)
				await checkpoint?.delete(pendingKey)
			throw error
		}
		await checkpoint?.set(callKey, output)
		if (kind === "run")
			await checkpoint
				?.delete(pendingKey)
				.catch((error) => console.warn("Shell result saved; checkpoint cleanup needs repair:", error))
		lastOutput = output
		return output
	}

	async function renderMedia(kind: "image" | "video", args: Record<string, unknown>): Promise<ToolResult> {
		return JSON.parse(
			await checkpointed(`${kind}-render`, kind, async (callKey) => {
				if (playbookId !== `generate-clara-${kind}` || !runId)
					throw new Error("Media rendering requires its durable playbook")
				assertToolAllowed(
					toolPermissionScope,
					kind === "video" ? "generate_video" : args.operation === "edit" ? "edit_image" : "generate_image",
				)
				const { dispatchToolJob } = await import("../tools/jobs/service")
				const result = await stepControl.wait(
					dispatchToolJob({
						name: `${kind}_render`,
						args,
						callId: `${runtime.loopPath}/${runtime.stepId}/${callKey}`,
						owner: {
							userId: currentUserId(),
							runId,
							profile: toolPermissionScope.profile,
							sessionId: toolPermissionScope.sessionId,
							workspace,
						},
						resources: kind === "video" ? ["host:gpu-b60"] : [],
						dependencies: [],
						signal,
					}),
				)
				return JSON.stringify(result)
			}),
		) as ToolResult
	}

	const ctx: OrchestratorContext = {
		imageSource: async (path) =>
			JSON.parse(
				await checkpointed("image-source", path, async () => {
					assertToolAllowed(toolPermissionScope, "edit_image")
					const { imageSource } = await import("./image-render")
					return JSON.stringify(await imageSource(path))
				}),
			) as { path: string; width: number; height: number; nsfw: boolean; sha256: string },
		renderImage: (args) => renderMedia("image", args),
		renderVideo: (args) => renderMedia("video", args),
		videoSource: async (path) =>
			JSON.parse(
				await checkpointed("video-source", path, async () => {
					assertToolAllowed(toolPermissionScope, "generate_video")
					const { videoSource } = await import("./video-render")
					return JSON.stringify(videoSource(path))
				}),
			) as { asset_id: string; tool?: string; styles: unknown } | null,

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
					const execute = async (callSignal?: AbortSignal, parentJobId?: string) => {
						const result = await callBuiltinTool(name, args, {
							...toolContext,
							signal: callSignal ?? signal,
							parentJobId,
							invocationId: `${runId}:${runtime.loopPath}/${runtime.stepId}/${callKey}`,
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
								owner: {
									userId: currentUserId(),
									runId,
									profile: toolPermissionScope.profile,
									sessionId: toolPermissionScope.sessionId,
									workspace,
								},
								resources: executionResources(name, currentUserId()),
								dependencies: [],
								signal,
							}),
						)
					} else result = await stepControl.wait(execute())
					return JSON.stringify(result)
				}),
			) as ToolResult,
		finish: async (result) => {
			await checkpointed("result", "final", () => Promise.resolve(encodePlaybookResult(result)))
		},
		prompt: (file, options) => checkpointed("prompt", file, () => executePrompt(file, options)),
		run: (file, options) => checkpointed("run", file, () => executeRun(file, options)),
		tool: (name, args, options) =>
			checkpointed("tool", name, (callKey) => executeTool(name, args, options, callKey)),
		magi: (file, options) => checkpointed("magi", file, () => executeMagi(file, options)),
		playbook: { id: playbookId, dir: playbookDir, cwd: workDir, runId },
	}

	// Console progress travels with the run's structured events, never a separate file log.
	const formatArg = (value: unknown): string => {
		if (typeof value === "string") return value
		try {
			return JSON.stringify(value)
		} catch {
			return String(value)
		}
	}
	const consoleLog = (...args: unknown[]): void => {
		const text = args.map(formatArg).join(" ")
		eventQueue.push({
			type: "node:token",
			id: runtime.stepId,
			text: `${text}\n`,
			...(runtime.loopPath ? { loopPath: runtime.loopPath } : {}),
		})
	}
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
		"imageSource",
		"renderImage",
		"videoSource",
		"renderVideo",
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
				ctx.imageSource,
				ctx.renderImage,
				ctx.videoSource,
				ctx.renderVideo,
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
