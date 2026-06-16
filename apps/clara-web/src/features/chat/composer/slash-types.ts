import type { SkillRecord, SlashCommandDefinition } from "@clara/shared"

export type SlashItem =
	| (SlashCommandDefinition & { kind: "command" })
	| { kind: "skill"; name: string; usage: string; description: string; skill: SkillRecord }

export type CommandPanelMode = "help" | "sessions" | "models" | null
