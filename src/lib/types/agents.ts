export interface AgentConfig {
	id: string
	name: string
	description: string
	temperature?: number
	skills: string[]
}

export interface ResolvedAgent extends AgentConfig {
	systemPrompt: string
}
