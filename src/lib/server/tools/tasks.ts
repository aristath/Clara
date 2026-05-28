import { errorMessage } from "$lib/errors"
import { currentUserId } from "../core/users"
import { getAppHandle, type TaskRun, type TaskRunStatus } from "../core/app-db"
import { llmString } from "../llm/strings"
import { startManualTaskRun } from "../tasks/manual-runs"
import { getTaskByName, listTasks } from "../tasks/definitions"
import { normalizeTaskInputs } from "../tasks/input-values"
import { normalizeRunMode } from "$lib/run-mode"
import { optionalBooleanArg, optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"

const TASK_RUN_TERMINAL_STATUSES = new Set<TaskRunStatus>(["succeeded", "failed", "cancelled", "interrupted"])
const TASK_RUN_WAIT_POLL_MS = 1000
const TASK_RUN_MAX_WAIT_SECONDS = 300

interface TaskRunOutput {
	stepId: string | null
	label: string | null
	output: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		timer.unref?.()
	})
}

function normalizeWaitSeconds(value: unknown): number {
	const seconds = optionalFiniteNumberArg(value, "wait_seconds")
	if (seconds === undefined) return 0
	if (seconds < 0) throw new Error("wait_seconds must be greater than or equal to 0")
	return Math.min(TASK_RUN_MAX_WAIT_SECONDS, Math.floor(seconds))
}

function latestTaskRunOutput(runId: string): TaskRunOutput | null {
	const events = getAppHandle().listTaskRunEvents(runId, 10_000)
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index]
		if (event.eventType !== "node:complete") continue
		if (!isRecord(event.payload)) continue
		if (typeof event.payload.output !== "string") continue
		return {
			stepId: event.stepId,
			label: typeof event.payload.label === "string" ? event.payload.label : event.stepId,
			output: event.payload.output,
		}
	}
	return null
}

async function readTaskRun(runId: string, waitSeconds: number): Promise<{ run: TaskRun; output: TaskRunOutput | null; waitedMs: number }> {
	const startedAt = Date.now()
	const deadline = startedAt + waitSeconds * 1000
	let run = getAppHandle().getTaskRun(runId)
	while (run && !TASK_RUN_TERMINAL_STATUSES.has(run.status) && Date.now() < deadline) {
		await sleep(Math.min(TASK_RUN_WAIT_POLL_MS, Math.max(1, deadline - Date.now())))
		run = getAppHandle().getTaskRun(runId)
	}
	if (!run) throw new Error(`Task run "${runId}" not found`)
	return {
		run,
		output: latestTaskRunOutput(runId),
		waitedMs: Date.now() - startedAt,
	}
}

function formatTaskRunResult(run: TaskRun, output: TaskRunOutput | null, waitedMs: number): string {
	const waited = waitedMs >= 500 ? ` Waited ${Math.round(waitedMs / 1000)}s.` : ""
	const title = run.title ? ` "${run.title}"` : ""
	if (run.status === "succeeded") {
		return output
			? `Task run${title} (${run.id}) succeeded.${waited}\nFinal output from ${output.label ?? output.stepId ?? "last completed step"}:\n${output.output}`
			: `Task run${title} (${run.id}) succeeded.${waited}\nNo final step output was recorded.`
	}
	if (run.status === "failed") {
		const parts = [`Task run${title} (${run.id}) failed: ${run.error ?? "unknown error"}.${waited}`]
		if (output) parts.push(`Last completed output from ${output.label ?? output.stepId ?? "last completed step"}:\n${output.output}`)
		return parts.join("\n")
	}
	if (run.status === "cancelled" || run.status === "interrupted") {
		return `Task run${title} (${run.id}) is ${run.status}.${run.error ? ` ${run.error}` : ""}${waited}`
	}
	const currentStep = run.currentStepId ? ` Current step: ${run.currentStepId}.` : ""
	return `Task run${title} (${run.id}) is ${run.status}.${currentStep}${waited}`
}

export const taskTools: BuiltinTool[] = [
	{
		name: "list_tasks",
		definition: {
			type: "function",
			function: {
				name: "list_tasks",
				description: "",
				parameters: {
					type: "object",
					properties: {
						enabled_only: { type: "boolean", description: "" },
					},
				},
			},
		},
		execute: async ({ enabled_only }) => {
			const onlyEnabled = optionalBooleanArg(enabled_only, "enabled_only") === true
			const tasks = listTasks().filter((task) => !onlyEnabled || task.enabled)
			const lines = tasks.map((task) => {
				const description = task.description?.trim()
				const status = task.enabled ? "" : " (disabled)"
				return `- ${task.id}: ${task.name}${status}${description ? ` - ${description}` : ""}`
			})
			return {
				ok: true,
				text: llmString("tool_results.task.list", {
					count: tasks.length,
					tasks: lines.join("\n") || "(none)",
				}),
				data: {
					count: tasks.length,
					tasks: tasks.map((task) => ({
						id: task.id,
						name: task.name,
						description: task.description ?? "",
						enabled: task.enabled,
					})),
				},
			}
		},
	},
	{
		name: "run_task",
		definition: {
			type: "function",
			function: {
				name: "run_task",
				description: "",
				parameters: {
					type: "object",
					properties: {
						task_id: { type: "string", description: "" },
						inputs: {
							type: "object",
							additionalProperties: {
								anyOf: [
									{ type: "string" },
									{ type: "number" },
									{ type: "boolean" },
								],
							},
							description: "",
						},
						mode: { type: "string", enum: ["fast", "balanced", "deep"], description: "" },
					},
					required: ["task_id"],
				},
			},
		},
		execute: async (args) => {
			const requestedTask = requiredStringArg(args.task_id ?? args.task, "task_id").trim()
			const task = getTaskByName(requestedTask)
			if (!task) throw new Error(`Task "${requestedTask}" not found`)

			const inputs = normalizeTaskInputs(args.inputs)
			const mode = normalizeRunMode(args.mode)
			const { taskRunId } = await startManualTaskRun({
				taskId: task.id,
				triggeringUserId: currentUserId(),
				body: { inputs, mode },
			})

			return {
				ok: true,
				text: llmString("tool_results.task.started", {
					task_name: task.name,
					task_id: task.id,
					run_id: taskRunId,
					mode,
				}),
				data: {
					runId: taskRunId,
					taskId: task.id,
					taskName: task.name,
					mode,
					status: "queued",
					inputs: inputs ?? {},
				},
			}
		},
	},
	{
		name: "read_task_run",
		definition: {
			type: "function",
			function: {
				name: "read_task_run",
				description: "",
				parameters: {
					type: "object",
					properties: {
						run_id: { type: "string", description: "" },
						wait_seconds: { type: "number", description: "" },
					},
					required: ["run_id"],
				},
			},
		},
		execute: async (args) => {
			const runId = requiredStringArg(args.run_id ?? args.runId, "run_id").trim()
			const waitSeconds = normalizeWaitSeconds(args.wait_seconds ?? args.waitSeconds)
			try {
				const { run, output, waitedMs } = await readTaskRun(runId, waitSeconds)
				return {
					ok: run.status === "succeeded",
					text: formatTaskRunResult(run, output, waitedMs),
					data: {
						runId: run.id,
						taskId: run.taskId,
						status: run.status,
						final: TASK_RUN_TERMINAL_STATUSES.has(run.status),
						currentStepId: run.currentStepId,
						outputStepId: output?.stepId ?? null,
						waitedSeconds: Math.round(waitedMs / 1000),
					},
				}
			} catch (err: unknown) {
				return {
					ok: false,
					text: `Could not read task run "${runId}": ${errorMessage(err)}`,
					data: { runId, status: "not_found" },
				}
			}
		},
	},
]
