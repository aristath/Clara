import type OpenAI from "openai"
import type { ToolContext } from "./types"

export function getContextualToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const result: OpenAI.Chat.ChatCompletionTool[] = []

	if (ctx?.taskRunner) {
		result.push({
			type: "function",
			function: {
				name: "run_task",
				description: "Run a named task as a sub-task and return its final output. Use this to delegate structured multi-step work to a predefined task.",
				parameters: {
					type: "object",
					properties: {
						task: {
							type: "string",
							description: "Name or slug of the task to run.",
						},
						inputs: {
							type: "object",
							additionalProperties: { type: "string" },
							description: "Optional key-value pairs to inject as inputs. The task can reference them as {{key.output}}.",
						},
					},
					required: ["task"],
				},
			},
		})
	}

	if (ctx?.taskEnqueuer) {
		result.push({
			type: "function",
			function: {
				name: "enqueue_task",
				description: "Queue a task to run later through the device-wide scheduler. Use this to fan out independent task jobs without blocking the current task.",
				parameters: {
					type: "object",
					properties: {
						task: {
							type: "string",
							description: "Name or slug of the task to queue.",
						},
						inputs: {
							type: "object",
							additionalProperties: { type: "string" },
							description: "Optional key-value inputs. The queued task can reference them as {{key.output}}.",
						},
						title: {
							type: "string",
							description: "Optional human-readable queue title, such as Generate queries for EXAMPLE.US.",
						},
						dedupe_key: {
							type: "string",
							description: "Optional key used to avoid duplicate queued/claimed/running work, such as task-id:EXAMPLE.US.",
						},
						priority: {
							type: "number",
							description: "Optional queue priority. Higher priority runs first.",
						},
					},
					required: ["task"],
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
							description: "The task for the subagent. Be self-contained - include all context it needs since it shares no history with the current conversation.",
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
				description: `Load a skill to gain specialised capabilities for the current task. Call this when a user's request matches a skill's purpose - the skill's instructions will be returned for you to follow.\n\nAvailable skills:\n${listing}`,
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

export async function callContextualTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext
): Promise<string | null> {
	if (name === "run_task") {
		if (!ctx?.taskRunner) return "run_task is not available in this context."
		const task = String(args.task ?? "")
		const inputs = normalizeInputs(args.inputs)
		return ctx.taskRunner(task, inputs)
	}

	if (name === "enqueue_task") {
		if (!ctx?.taskEnqueuer) return "enqueue_task is not available in this context."
		const task = String(args.task ?? "")
		const title = args.title ? String(args.title) : undefined
		const dedupeKey = args.dedupe_key ? String(args.dedupe_key) : undefined
		const priority = typeof args.priority === "number" && Number.isFinite(args.priority) ? Math.floor(args.priority) : undefined
		return ctx.taskEnqueuer(task, { inputs: normalizeInputs(args.inputs), title, dedupeKey, priority })
	}

	if (name === "spawn_agent") {
		if (!ctx?.agentRunner) return "spawn_agent is not available in this context."
		const prompt       = String(args.prompt ?? "")
		const agent        = args.agent        ? String(args.agent)        : undefined
		const systemPrompt = args.system_prompt ? String(args.system_prompt) : undefined
		return ctx.agentRunner(prompt, { agent, systemPrompt })
	}

	if (name === "use_skill") {
		const skillName = String(args.name ?? "")
		const skill = ctx?.skills?.find((s) => s.name === skillName)
		if (!skill) return `Skill '${skillName}' not found.`
		return `# Skill: ${skill.name}\n\n${skill.content}`
	}

	return null
}

function normalizeInputs(rawInputs: unknown): Record<string, string> | undefined {
	if (!rawInputs || typeof rawInputs !== "object" || Array.isArray(rawInputs)) return undefined
	return Object.fromEntries(Object.entries(rawInputs as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
}
