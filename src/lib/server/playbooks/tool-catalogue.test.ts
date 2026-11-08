import { expect, it } from "vitest"
import { getBuiltinToolDefinitions } from "../tools/registry"

it("exposes skills to the native playbook tool catalogue", () => {
	const skills = [
		{
			id: "create-skill",
			name: "create-skill",
			description: "Create or update a skill.",
			content: "Use the skill folder.",
		},
	]
	const names = getBuiltinToolDefinitions({ skills, profile: "playbooks" })
		.filter((tool) => tool.type === "function")
		.map((tool) => tool.function.name)
	expect(names).toContain("load_skill")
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
