export type AvatarValue = number | [number, number]

export interface AvatarStatus {
	expression: string
	value: AvatarValue
	revision?: number
}

export interface AvatarIntensityRange {
	rangeMin: number
	rangeMax: number
	finalRangeMin: number
	finalRangeMax: number
	rampTimeSeconds: number
}

export type AvatarRestoreTarget = "previous" | "idle" | "none"

export interface AvatarRuleFilter {
	toolName?: string
	taskId?: string
	stepId?: string
	channel?: "content" | "reasoning"
	errorOnly?: boolean
}

export interface AvatarExpressionRule extends AvatarIntensityRange {
	id: string
	enabled: boolean
	name: string
	eventType: string
	filter: AvatarRuleFilter
	expression: string
	restore: AvatarRestoreTarget
	holdSeconds: number
	priority: number
	updatedAt: number
}

export interface AvatarTriggerOption {
	eventType: string
	label: string
	category: string
	description: string
	filterKind?: "tool" | "task" | "step" | "channel" | "error"
	defaultFilter?: AvatarRuleFilter
}

export interface AvatarToolOption {
	name: string
	description: string
	source: "builtin" | "mcp"
	server?: string
}

export interface AvatarTaskOption {
	id: string
	name: string
}

export interface AvatarRuleOptions {
	triggers: AvatarTriggerOption[]
	tools: AvatarToolOption[]
	tasks: AvatarTaskOption[]
}
