export type SlashCommandName = "new" | "sessions" | "model" | "clear" | "help"
export interface SlashCommandDefinition {
	name: SlashCommandName
	usage: string
	description: string
}
export interface SlashCommandInvocation {
	name: string
	args: string[]
}
export declare const SLASH_COMMANDS: SlashCommandDefinition[]
export declare function parseSlashCommand(input: string): SlashCommandInvocation | null
export declare function isSlashCommandName(value: string): value is SlashCommandName
