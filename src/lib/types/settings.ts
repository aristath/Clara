import type { AutonomySettings } from "$lib/autonomy-settings"

export const DEFAULT_URL_SUMMARIZER_BASE_URL = "http://127.0.0.1:8890"

export interface MCPServerConfig {
	name: string
	transport?: "stdio" | "http"
	command?: string
	args?: string[]
	env?: Record<string, string>
	url?: string
}

export type ToolPermissionProfileId = "chat" | "autonomy"
export type ToolPermissionValue = "allow" | "deny"

export interface ToolPermissionProfileSettings {
	default: ToolPermissionValue
	tools: Record<string, ToolPermissionValue>
}

export interface ToolPermissionsSettings {
	profiles: Partial<Record<ToolPermissionProfileId, ToolPermissionProfileSettings>>
}

export interface ToolIntentGuardSettings {
	enabled: boolean
	preTurnPhrases: string[]
	postTurnPhrases: string[]
}

export interface DeviceSettings {
	llmBaseUrl: string
	llmApiKey: string
	defaultModel: string
	urlSummarizerBaseUrl?: string
	activityHeartbeatMs?: number
	mcpServers: MCPServerConfig[]
	toolPermissions?: ToolPermissionsSettings
	toolIntentGuard?: ToolIntentGuardSettings
	autonomy?: AutonomySettings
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
