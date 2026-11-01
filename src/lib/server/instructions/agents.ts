import { llmString } from "../llm/strings"
import type { AgentConfig, ResolvedAgent } from "$lib/types/agents"
import { instructionsRead } from "./engine.ts"

type WireAgent = Omit<AgentConfig, "temperature"> & { temperature?: number | string }
function agentConfig(agent: WireAgent): AgentConfig {
	return {
		...agent,
		temperature: typeof agent.temperature === "string" ? Number(agent.temperature) : agent.temperature,
	}
}
export async function listAgents(): Promise<AgentConfig[]> {
	return (await instructionsRead<WireAgent[]>("list-agents")).map(agentConfig)
}
export async function resolveAgent(id: string, options: { skills?: boolean } = {}): Promise<ResolvedAgent | null> {
	const resolved = await instructionsRead<
		| (WireAgent & {
				body: string
				skillBlocks: { name: string; content: string }[]
		  })
		| null
	>("resolve-agent", { id, skills: options.skills !== false })
	if (!resolved) return null
	const { body, skillBlocks, ...agent } = resolved
	return {
		...agentConfig(agent),
		systemPrompt:
			body +
			skillBlocks
				.map((skill) => llmString("agents.skill_block", { skill_name: skill.name, content: skill.content }))
				.join(""),
	}
}
