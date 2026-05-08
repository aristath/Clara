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
	memoryStore?: {
		pgvector?: {
			userId?: string
			collectionName?: string
			vectorStoreConfig?: Record<string, unknown>
			embeddingModel?: string
			embeddingBaseUrl?: string
			embeddingApiKey?: string
			embeddingDims?: number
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
