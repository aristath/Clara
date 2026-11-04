import type { ModelClient } from "../llm/native-request"
import { describe, expect, it } from "vitest"
import { getBuiltinToolDefinitions } from "../tools/registry"
import { createAgentToolContext } from "./agent-tool-context"

describe("createAgentToolContext", () => {
	it("exposes skills to playbook LLM tool context", () => {
		const context = createAgentToolContext({
			client: {} as ModelClient,
			model: "test-model",
			mcpHandles: [],
			workspace: "/tmp",
			playbookId: "test-playbook",
			playbookCwd: "/tmp/test-playbook",
			playbookCwdResolver: (playbookId) => `/tmp/${playbookId}`,
			reasoningEffort: "medium",
			toolPermissionScope: { profile: "chat", settings: {} },
			signal: () => undefined,
			skills: [
				{
					id: "create-skill",
					name: "create-skill",
					description: "Create or update a skill.",
					content: "Use the skill folder.",
				},
			],
		})

		const names = getBuiltinToolDefinitions(context)
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.function.name)
		expect(names).toContain("load_skill")
		expect(context.skills?.map((skill) => skill.name)).toEqual(["create-skill"])
	})
})

it("advertises configured reasoning labels for run_playbook without a mode parameter", () => {
	const tool = getBuiltinToolDefinitions({ reasoningLevels: ["quick", "thorough"] }).find(
		(tool) => tool.type === "function" && tool.function.name === "run_playbook",
	)
	if (tool?.type !== "function") throw new Error("Missing playbook tool")
	const properties = tool.function.parameters?.properties as Record<string, { enum?: string[] }>
	expect(properties).not.toHaveProperty("mode")
	expect(properties.reasoning_effort.enum).toEqual(["quick", "thorough"])
})
