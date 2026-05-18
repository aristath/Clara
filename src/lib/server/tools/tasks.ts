import { currentUserId } from "../core/users"
import { llmString } from "../llm/strings"
import { startManualTaskRun } from "../tasks/manual-runs"
import { getTaskByName, listTasks } from "../tasks/definitions"
import { normalizeTaskInputs } from "../tasks/input-values"
import { normalizeRunMode } from "$lib/run-mode"
import { optionalBooleanArg, requiredStringArg, type BuiltinTool } from "./types"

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
				runAsUserId: currentUserId(),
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
]
