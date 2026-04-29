import { readFile, writeFile, readdir } from "node:fs/promises"
import { exec } from "node:child_process"
import { promisify } from "node:util"
import type OpenAI from "openai"
import { queryDatabase } from "./databases"
import type { Skill } from "./skills"

const execAsync = promisify(exec)

interface BuiltinTool {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	execute: (args: Record<string, unknown>) => Promise<string>
}

const tools: BuiltinTool[] = [
	{
		name: "read_file",
		definition: {
			type: "function",
			function: {
				name: "read_file",
				description: "Read the contents of a file at the given path.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Absolute or relative path to the file." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => {
			return readFile(String(path), "utf-8")
		},
	},

	{
		name: "write_file",
		definition: {
			type: "function",
			function: {
				name: "write_file",
				description: "Write content to a file. Creates the file if it doesn't exist.",
				parameters: {
					type: "object",
					properties: {
						path:    { type: "string",  description: "Absolute or relative path to the file." },
						content: { type: "string",  description: "Content to write." },
						append:  { type: "boolean", description: "Append to the file instead of overwriting it." },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: async ({ path, content, append }) => {
			await writeFile(String(path), String(content), {
				encoding: "utf-8",
				flag: append ? "a" : "w",
			})
			return `OK — wrote ${String(content).length} bytes to ${path}`
		},
	},

	{
		name: "list_directory",
		definition: {
			type: "function",
			function: {
				name: "list_directory",
				description: "List files and subdirectories at a path.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Directory path to list." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => {
			const entries = await readdir(String(path), { withFileTypes: true })
			return entries
				.map((e) => `${e.isDirectory() ? "dir " : "file"} ${e.name}`)
				.join("\n")
		},
	},

	{
		name: "run_shell",
		definition: {
			type: "function",
			function: {
				name: "run_shell",
				description: "Run a shell command and return its stdout and stderr.",
				parameters: {
					type: "object",
					properties: {
						command: { type: "string", description: "Shell command to execute." },
						cwd:     { type: "string", description: "Working directory (optional)." },
						timeout: { type: "number", description: "Timeout in seconds (default 30)." },
					},
					required: ["command"],
				},
			},
		},
		execute: async ({ command, cwd, timeout }) => {
			const ms = (typeof timeout === "number" ? timeout : 30) * 1000
			const { stdout, stderr } = await execAsync(String(command), {
				cwd: cwd ? String(cwd) : undefined,
				timeout: ms,
			})
			const parts: string[] = []
			if (stdout.trim()) parts.push(stdout.trim())
			if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`)
			return parts.join("\n") || "(no output)"
		},
	},

	{
		name: "fetch_url",
		definition: {
			type: "function",
			function: {
				name: "fetch_url",
				description: "Fetch a URL and return its content as plain text. HTML tags are stripped.",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "The URL to fetch." },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url }) => {
			const res = await fetch(String(url), {
				headers: { "User-Agent": "Mozilla/5.0 (compatible; assistant-bot/1.0)" },
			})
			if (!res.ok) {
				throw new Error(`Request failed with ${res.status} ${res.statusText}`)
			}
			const text = await res.text()
			// Strip tags and collapse whitespace; cap at 50 000 chars
			return text
				.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
				.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
				.replace(/<[^>]+>/g, " ")
				.replace(/&nbsp;/g, " ")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 50_000)
		},
	},
]

export interface ToolContext {
	allowedDatabases?: string[]
	skills?: Skill[]
}

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const result: OpenAI.Chat.ChatCompletionTool[] = tools.map((t) => t.definition)

	const dbs = ctx?.allowedDatabases ?? []
	if (dbs.length > 0) {
		result.push({
			type: "function",
			function: {
				name: "db_query",
				description: "Execute a SQL query against a named database. Use SELECT to read, INSERT OR REPLACE to upsert.",
				parameters: {
					type: "object",
					properties: {
						database: { type: "string", enum: dbs, description: "Database ID to query." },
						sql:      { type: "string", description: "SQL statement to execute." },
						params:   { type: "array",  items: { type: ["string", "number", "boolean", "null"] }, description: "Optional positional parameters (? placeholders)." },
					},
					required: ["database", "sql"],
				},
			},
		})
	}

	const skills = ctx?.skills ?? []
	if (skills.length > 0) {
		const listing = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
		result.push({
			type: "function",
			function: {
				name: "use_skill",
				description: `Load a skill to gain specialised capabilities for the current task. Call this when a user's request matches a skill's purpose — the skill's instructions will be returned for you to follow.\n\nAvailable skills:\n${listing}`,
				parameters: {
					type: "object",
					properties: {
						name: {
							type: "string",
							enum: skills.map((s) => s.name),
							description: "Name of the skill to load.",
						},
					},
					required: ["name"],
				},
			},
		})
	}

	return result
}

export async function callBuiltinTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext
): Promise<string | null> {
	if (name === "db_query") {
		const db      = String(args.database ?? "")
		const sql     = String(args.sql ?? "")
		const params  = Array.isArray(args.params) ? args.params as unknown[] : []
		const allowed = ctx?.allowedDatabases ?? []
		if (!allowed.includes(db)) return `Database "${db}" is not available for this step.`
		return queryDatabase(db, sql, params)
	}

	if (name === "use_skill") {
		const skillName = String(args.name ?? "")
		const skill = ctx?.skills?.find((s) => s.name === skillName)
		if (!skill) return `Skill '${skillName}' not found.`
		return `# Skill: ${skill.name}\n\n${skill.content}`
	}

	const tool = tools.find((t) => t.name === name)
	if (!tool) return null
	return tool.execute(args)
}
