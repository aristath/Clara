import { describe, expect, it, vi } from "vitest"
import { prepareToolStep, runPreparedToolStep } from "./tool-step"
import type { MCPClientHandle } from "../integrations/mcp"
import type { ExecutionStep } from "./execution-types"

describe("prepareToolStep", () => {
	it("keeps historical MCP child names compatible with canonical tools and checks canonical permissions", async () => {
		const callTool = vi.fn(() => Promise.resolve({ content: [{ type: "text", text: "found" }] }))
		const handles: MCPClientHandle[] = [
			{
				name: "search",
				client: { callTool } as never,
				tools: [{ name: "find_items", description: "Find items", inputSchema: { type: "object" } }],
			},
		]
		for (const toolName of ["find_items", "mcp__search__find_items"])
			expect(
				await runPreparedToolStep({ toolName, args: { query: "Clara" }, taskCwd: "/tmp" }, handles, {}),
			).toBe("found")
		expect(callTool).toHaveBeenCalledTimes(2)
		await expect(
			runPreparedToolStep(
				{ toolName: "find_items", args: {}, taskCwd: "/tmp" },
				handles,
				{},
				{
					profile: "tasks",
					settings: {
						toolPermissions: {
							profiles: { tasks: { default: "allow", tools: { mcp__search__find_items: "deny" } } },
						},
					},
				},
			),
		).rejects.toThrow("denied for Tasks")
		expect(callTool).toHaveBeenCalledTimes(2)
		await expect(
			runPreparedToolStep(
				{ toolName: "find_items", args: {}, taskCwd: "/tmp" },
				[...handles, { ...handles[0], name: "other" }],
				{},
			),
		).rejects.toThrow("ambiguous")
	})
	it("preserves structured values from exact .json templates", () => {
		const step: ExecutionStep = {
			type: "tool",
			id: "add-event",
			label: "Add Event",
			config: {
				tool: "event_item_add",
				args: {
					title: "{{item.title}}",
					all_day: "{{item.all_day.json}}",
					metadata: "{{item.metadata.json}}",
					at: "{{item.at.json}}",
					duration: "{{item.duration.json}}",
					recurrence: "{{item.recurrence.json}}",
				},
			},
		}

		const prepared = prepareToolStep(
			step,
			new Map(),
			[
				JSON.stringify({
					title: "Food log",
					all_day: true,
					metadata: { kind: "log", domain: "food" },
					at: { year: 2026, month: 5, day: 29 },
					duration: null,
					recurrence: null,
				}),
			],
			"/tmp/workspace",
			"demo-task",
			"/tmp/task-cwd",
			(taskId) => `/tmp/tasks/${taskId}`,
		)

		expect(prepared.args).toEqual({
			title: "Food log",
			all_day: true,
			metadata: { kind: "log", domain: "food" },
			at: { year: 2026, month: 5, day: 29 },
			duration: null,
			recurrence: null,
		})
	})

	it("expands task cwd placeholders in tool args", () => {
		const step: ExecutionStep = {
			type: "tool",
			id: "read-task-file",
			label: "Read Task File",
			config: {
				tool: "read_file",
				args: {
					path: "TASK_CWD/input.json",
					current: "Task_CWD()/output.json",
					sibling: 'Task_CWD("future-task")/output.json',
					env: "$TASK_CWD",
					bracedEnv: "${TASK_CWD}",
				},
			},
		}

		const prepared = prepareToolStep(
			step,
			new Map(),
			[],
			"/tmp/workspace",
			"demo-task",
			"/tmp/task-cwd",
			(taskId) => `/tmp/tasks/${taskId}`,
		)

		expect(prepared.args).toEqual({
			path: "/tmp/task-cwd/input.json",
			current: "/tmp/task-cwd/output.json",
			sibling: "/tmp/tasks/future-task/output.json",
			env: "$TASK_CWD",
			bracedEnv: "${TASK_CWD}",
		})
		expect(prepared.usesTaskCwd).toBe(true)
	})
})
