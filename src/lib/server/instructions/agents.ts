import type { AgentConfig, ResolvedAgent } from "$lib/types/agents"
import { instructionsRead } from "./engine.ts"

// JSON omits undefined properties; retain the caller's explicit optional fields.
export async function listAgents(): Promise<AgentConfig[]> {
	return (await instructionsRead<AgentConfig[]>("list-agents")).map((agent) => ({
		...agent,
		temperature: agent.temperature,
	}))
}
export async function resolveAgent(id: string, options: { skills?: boolean } = {}): Promise<ResolvedAgent | null> {
	const agent = await instructionsRead<ResolvedAgent | null>("resolve-agent", {
		id,
		skills: options.skills !== false,
	})
	return agent ? { ...agent, temperature: agent.temperature } : null
}
