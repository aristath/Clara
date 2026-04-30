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

export interface AgentRunOpts {
	agent?: string
	systemPrompt?: string
}

export interface ToolContext {
	skills?: Skill[]
	agentRunner?: (prompt: string, opts?: AgentRunOpts) => Promise<string>
	workflowRunner?: (nameOrSlug: string, inputs?: Record<string, string>) => Promise<string>
}

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const result: OpenAI.Chat.ChatCompletionTool[] = tools.map((t) => t.definition)

	result.push({
		type: "function",
		function: {
			name: "db_query",
			description: "Execute a SQL query against a named database. Use SELECT to read, INSERT OR REPLACE to upsert.",
			parameters: {
				type: "object",
				properties: {
					database: { type: "string", description: "Database ID to query." },
					sql:      { type: "string", description: "SQL statement to execute." },
					params:   { type: "array",  items: { type: ["string", "number", "boolean", "null"] }, description: "Optional positional parameters (? placeholders)." },
				},
				required: ["database", "sql"],
			},
		},
	})

	if (ctx?.workflowRunner) {
		result.push({
			type: "function",
			function: {
				name: "run_workflow",
				description: "Run a named workflow as a sub-task and return its final output. Use this to delegate structured multi-step work to a predefined workflow.",
				parameters: {
					type: "object",
					properties: {
						workflow: {
							type: "string",
							description: "Name or slug of the workflow to run.",
						},
						inputs: {
							type: "object",
							additionalProperties: { type: "string" },
							description: "Optional key-value pairs to inject as inputs. The workflow can reference them as {{key.output}}.",
						},
					},
					required: ["workflow"],
				},
			},
		})
	}

	if (ctx?.agentRunner) {
		result.push({
			type: "function",
			function: {
				name: "spawn_agent",
				description: "Spawn an independent subagent with its own context window to handle a focused task. The subagent runs in isolation and returns its final output. Use this to delegate research, analysis, or any task that would otherwise pollute the current context.",
				parameters: {
					type: "object",
					properties: {
						prompt: {
							type: "string",
							description: "The task for the subagent. Be self-contained — include all context it needs since it shares no history with the current conversation.",
						},
						agent: {
							type: "string",
							description: "Name of a configured agent to use (provides its system prompt and temperature). If omitted, uses the default model with no system prompt.",
						},
						system_prompt: {
							type: "string",
							description: "Custom system prompt for the subagent. Ignored when agent is specified.",
						},
					},
					required: ["prompt"],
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
	if (name === "run_workflow") {
		if (!ctx?.workflowRunner) return "run_workflow is not available in this context."
		const workflow = String(args.workflow ?? "")
		const rawInputs = args.inputs
		const inputs = (rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs))
			? Object.fromEntries(Object.entries(rawInputs as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
			: undefined
		return ctx.workflowRunner(workflow, inputs)
	}

	if (name === "spawn_agent") {
		if (!ctx?.agentRunner) return "spawn_agent is not available in this context."
		const prompt       = String(args.prompt ?? "")
		const agent        = args.agent        ? String(args.agent)        : undefined
		const systemPrompt = args.system_prompt ? String(args.system_prompt) : undefined
		return ctx.agentRunner(prompt, { agent, systemPrompt })
	}

	if (name === "db_query") {
		const db     = String(args.database ?? "")
		const sql    = String(args.sql ?? "")
		const params = Array.isArray(args.params) ? args.params as unknown[] : []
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
