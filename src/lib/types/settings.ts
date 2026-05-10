export interface MCPServerConfig {
	name: string
	command: string
	args?: string[]
	env?: Record<string, string>
}

export interface DeviceSettings {
	llmBaseUrl: string
	llmApiKey: string
	defaultModel: string
	mcpServers: MCPServerConfig[]
	postRunHook?: { taskId: string }
	workingMemoryContext?: {
		pastDays?: number
		futureDays?: number
	}
	memoryStore?: {
		mem0?: {
			userId?: string
			collectionName?: string
			vectorStoreProvider?: string
			vectorStoreConfig?: Record<string, unknown>
			embedderProvider?: string
			embeddingModel?: string
			embeddingBaseUrl?: string
			embeddingApiKey?: string
			embeddingDims?: number
			llmProvider?: string
			llmModel?: string
			llmBaseUrl?: string
			llmApiKey?: string
			disableHistory?: boolean
			infer?: boolean
			duplicateThreshold?: number
		}
	}
}

export interface UserPreferences {
	// Tokens; 0 disables compaction.
	contextSize: number
	// Path resolved when expanding @/ in tool args; defaults to the active user's data dir.
	workspace: string
	memoryContext?: {
		enabled?: boolean
		limit?: number
		minScore?: number
		maxChars?: number
		timeoutMs?: number
	}
}

export interface Settings extends DeviceSettings, UserPreferences {}
