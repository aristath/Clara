import { describe, expect, it, vi } from "vitest"
import { prepareToolStep, runPreparedToolStep } from "./tool-step"
import type { MCPClientHandle } from "../integrations/mcp"
import type { ExecutionStep } from "./execution-types"
const callTool = vi.hoisted(() => vi.fn(() => Promise.resolve({ text: "found", isError: false, images: [] })))
vi.mock("../integrations/mcp-engine", async (original) => ({
	...(await original<typeof import("../integrations/mcp-engine")>()),
	mcpQueryAsync: callTool,
}))

describe("prepareToolStep", () => {
	it("keeps historical MCP child names compatible with canonical tools and checks canonical permissions", async () => {
		const handles: MCPClientHandle[] = [
			{
				name: "search",
				generation: "search",
				tools: [{ name: "find_items", description: "Find items", inputSchema: { type: "object" } }],
			},
		]
		for (const toolName of ["find_items", "mcp__search__find_items"])
			expect(
				await runPreparedToolStep({ toolName, args: { query: "Clara" }, playbookCwd: "/tmp" }, handles, {
					invocationId: "run:step",
				}),
			).toBe("found")
		expect(callTool).toHaveBeenCalledTimes(2)
		expect(callTool).toHaveBeenLastCalledWith(
			"call",
			{ generation: "search", name: "find_items", args: { query: "Clara" }, callKey: "run:step" },
			undefined,
		)
		await expect(
			runPreparedToolStep(
				{ toolName: "find_items", args: {}, playbookCwd: "/tmp" },
				handles,
				{},
				{
					profile: "playbooks",
					settings: {
						toolPermissions: {
							profiles: { playbooks: { default: "allow", tools: { mcp__search__find_items: "deny" } } },
						},
					},
				},
			),
		).rejects.toThrow("denied for Playbooks")
		expect(callTool).toHaveBeenCalledTimes(2)
		await expect(
			runPreparedToolStep(
				{ toolName: "find_items", args: {}, playbookCwd: "/tmp" },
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
			"demo-playbook",
			"/tmp/playbook-cwd",
			(playbookId) => `/tmp/playbooks/${playbookId}`,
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

	it("expands playbook cwd placeholders in tool args", () => {
		const step: ExecutionStep = {
			type: "tool",
			id: "read-playbook-file",
			label: "Read Playbook File",
			config: {
				tool: "read_file",
				args: {
					path: "PLAYBOOK_CWD/input.json",
					current: "Playbook_CWD()/output.json",
					sibling: 'Playbook_CWD("future-playbook")/output.json',
					env: "$PLAYBOOK_CWD",
					bracedEnv: "${PLAYBOOK_CWD}",
				},
			},
		}

		const prepared = prepareToolStep(
			step,
			new Map(),
			[],
			"/tmp/workspace",
			"demo-playbook",
			"/tmp/playbook-cwd",
			(playbookId) => `/tmp/playbooks/${playbookId}`,
		)

		expect(prepared.args).toEqual({
			path: "/tmp/playbook-cwd/input.json",
			current: "/tmp/playbook-cwd/output.json",
			sibling: "/tmp/playbooks/future-playbook/output.json",
			env: "$PLAYBOOK_CWD",
			bracedEnv: "${PLAYBOOK_CWD}",
		})
		expect(prepared.usesPlaybookCwd).toBe(true)
	})
})
