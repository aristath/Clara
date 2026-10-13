import { describe, expect, it } from "vitest"
import type OpenAI from "openai"
import { getBuiltinToolDefinitions } from "../tools/registry"
import { createAgentToolContext } from "./agent-tool-context"

describe("createAgentToolContext", () => {
	it("exposes skills to playbook LLM tool context", () => {
		const context = createAgentToolContext({
			client: {} as OpenAI,
			model: "test-model",
			mcpHandles: [],
			workspace: "/tmp",
			playbookId: "test-playbook",
			playbookCwd: "/tmp/test-playbook",
			playbookCwdResolver: (playbookId) => `/tmp/${playbookId}`,
			runMode: "balanced",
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
