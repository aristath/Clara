import { parseArgs } from "./parse-args"

export type SlashCommandName = "new" | "sessions" | "model" | "clear" | "compact" | "help"

export interface SlashCommandDefinition {
	name: SlashCommandName
	usage: string
	description: string
}

export interface SlashCommandInvocation {
	name: string
	args: string[]
}

export const SLASH_COMMANDS: SlashCommandDefinition[] = [
	{ name: "new", usage: "/new", description: "Create a new chat." },
	{ name: "sessions", usage: "/sessions", description: "Open the session picker." },
	{ name: "model", usage: "/model [model-id]", description: "Show or change the active model." },
	{ name: "clear", usage: "/clear", description: "Clear the current chat." },
	{ name: "compact", usage: "/compact", description: "Compact the current chat now." },
	{ name: "help", usage: "/help", description: "Show slash commands." },
]

export function parseSlashCommand(input: string): SlashCommandInvocation | null {
	const trimmed = input.trim()
	if (!trimmed.startsWith("/")) return null
	const tokens = parseArgs(trimmed.slice(1))
	const name = tokens[0]?.toLowerCase() ?? ""
	return { name, args: tokens.slice(1) }
}

export function isSlashCommandName(value: string): value is SlashCommandName {
	return SLASH_COMMANDS.some((command) => command.name === value)
}

