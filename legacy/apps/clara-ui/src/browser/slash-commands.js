import { parseArgs } from "./args.js"
export const SLASH_COMMANDS = [
	{ name: "new", usage: "/new", description: "Create a new chat." },
	{ name: "sessions", usage: "/sessions", description: "Open the session picker." },
	{ name: "model", usage: "/model [model-id]", description: "Show or change the active model." },
	{ name: "clear", usage: "/clear", description: "Clear the current chat." },
	{ name: "help", usage: "/help", description: "Show slash commands." },
]
export function parseSlashCommand(input) {
	const trimmed = input.trim()
	if (!trimmed.startsWith("/")) return null
	const tokens = parseArgs(trimmed.slice(1))
	const name = tokens[0]?.toLowerCase() ?? ""
	return { name, args: tokens.slice(1) }
}
export function isSlashCommandName(value) {
	return SLASH_COMMANDS.some((command) => command.name === value)
}
