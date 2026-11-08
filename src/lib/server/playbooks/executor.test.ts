import { describe, expect, it } from "vitest"
import { interpretationCall } from "./interpretation-engine"
import type { ExecutionTarget } from "$lib/types/playbook-execution"
import type { PlaybookDefinition } from "$lib/types/playbook"

const playbookToExecutionTarget = (value: PlaybookDefinition) => interpretationCall<ExecutionTarget>("target", [value])

function playbook(overrides: Partial<PlaybookDefinition> = {}): PlaybookDefinition {
	return {
		id: "demo",
		name: "Demo",
		enabled: false,
		schedule: null,
		steps: [],
		...overrides,
	}
}

describe("playbookToExecutionTarget", () => {
	it("executes inline prompt, shell, and tool steps directly", () => {
		const target = playbookToExecutionTarget(
			playbook({
				cwd: "@/playbooks/artifacts/{{playbook-id}}",
				statePath: "@/playbooks/artifacts/demo/state.json",
				steps: [
					{ id: "pick", type: "prompt", label: "Pick", config: { prompt: "Pick one.", outputType: "json" } },
					{
						id: "fetch",
						type: "shell",
						timeout: 45,
						config: { command: "node scripts/fetch.mjs", cwd: "@/", outputType: "json" },
					},
					{
						id: "query",
						type: "tool",
						config: { tool: "todo_query", args: { query: { text: "garden" } }, outputType: "json" },
					},
				],
			}),
		)

		expect(target.steps).toEqual([
			{
				type: "prompt",
				id: "pick",
				label: "Pick",
				config: { prompt: "Pick one.", outputType: "json" },
			},
			{
				type: "shell",
				id: "fetch",
				label: "fetch",
				timeout: 45,
				config: { command: "node scripts/fetch.mjs", cwd: "@/", outputType: "json", timeout: 45 },
			},
			{
				type: "tool",
				id: "query",
				label: "query",
				config: { tool: "todo_query", args: { query: { text: "garden" } }, outputType: "json" },
			},
		])
		expect(target.cwd).toBe("@/playbooks/artifacts/{{playbook-id}}")
		expect(target.statePath).toBe("@/playbooks/artifacts/demo/state.json")
	})

	it("orders sibling steps by local dependencies", () => {
		const target = playbookToExecutionTarget(
			playbook({
				steps: [
					{ id: "second", type: "prompt", dependsOn: ["first"], config: { prompt: "second" } },
					{ id: "first", type: "prompt", config: { prompt: "first" } },
				],
			}),
		)

		expect(target.steps.map((step) => step.id)).toEqual(["first", "second"])
	})

	it("preserves control-flow blocks around inline steps", () => {
		const target = playbookToExecutionTarget(
			playbook({
				steps: [
					{ id: "collect", type: "prompt", config: { prompt: "Collect items.", outputType: "json" } },
					{
						type: "loop",
						id: "each",
						stepId: "collect",
						parseAs: "json-array",
						concurrency: 1,
						body: [
							{
								type: "condition",
								id: "has-item",
								question: "Is there an item?",
								yes: [{ id: "run", type: "shell", config: { command: "echo {{item}}" } }],
								no: [],
							},
						],
					},
				],
			}),
		)

		expect(target.steps[1]).toMatchObject({
			type: "loop",
			id: "each",
			config: { stepId: "collect", parseAs: "json-array", concurrency: 1 },
			body: [
				{
					type: "condition",
					id: "has-item",
					config: { question: "Is there an item?" },
					yes: [{ type: "shell", id: "run", config: { command: "echo {{item}}" } }],
					no: [],
				},
			],
		})
	})

	it("preserves file-backed loop sources", () => {
		const target = playbookToExecutionTarget(
			playbook({
				steps: [
					{ id: "fetch", type: "shell", config: { command: "touch universe.json" } },
					{
						type: "loop",
						id: "each",
						dependsOn: ["fetch"],
						itemsFrom: "@/playbooks/artifacts/demo/universe.json",
						parseAs: "json-array",
						body: [{ id: "run", type: "shell", config: { command: "echo {{item}}" } }],
					},
				],
			}),
		)

		expect(target.steps[1]).toMatchObject({
			type: "loop",
			id: "each",
			config: {
				itemsFrom: "@/playbooks/artifacts/demo/universe.json",
				parseAs: "json-array",
			},
		})
	})
})
