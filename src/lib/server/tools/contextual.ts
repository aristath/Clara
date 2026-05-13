import type OpenAI from "openai"
import { llmString } from "../llm/strings"
import { normalizeTaskInputs } from "../tasks/input-values"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type ToolContext } from "./types"

export function getContextualToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const result: OpenAI.Chat.ChatCompletionTool[] = []

	if (ctx?.taskEnqueuer) {
		result.push({
			type: "function",
			function: {
				name: "enqueue_task",
				description: "",
				parameters: {
					type: "object",
					properties: {
						task: {
							type: "string",
							description: "",
						},
						inputs: {
							type: "object",
							additionalProperties: { type: "string" },
							description: "",
						},
						title: {
							type: "string",
							description: "",
						},
						dedupe_key: {
							type: "string",
							description: "",
						},
						priority: {
							type: "number",
							description: "",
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
				description: "",
				parameters: {
					type: "object",
					properties: {
						prompt: {
							type: "string",
							description: "",
						},
						agent: {
							type: "string",
							description: "",
						},
						system_prompt: {
							type: "string",
							description: "",
						},
					},
					required: ["prompt"],
				},
			},
		})
	}

	const skills = ctx?.skills ?? []
	if (skills.length > 0) {
		result.push({
			type: "function",
			function: {
				name: "use_skill",
				description: "",
				parameters: {
					type: "object",
					properties: {
						name: {
							type: "string",
							enum: skills.map((s) => s.name),
							description: "",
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
	if (name === "enqueue_task") {
		if (!ctx?.taskEnqueuer) return llmString("tool_results.contextual.enqueue_unavailable")
		const task = requiredStringArg(args.task, "task")
		const title = optionalStringArg(args.title, "title")
		const dedupeKey = optionalStringArg(args.dedupe_key, "dedupe_key")
		const rawPriority = optionalFiniteNumberArg(args.priority, "priority")
		const priority = rawPriority === undefined ? undefined : Math.floor(rawPriority)
		return ctx.taskEnqueuer(task, { inputs: normalizeInputs(args.inputs), title, dedupeKey, priority })
	}

	if (name === "spawn_agent") {
		if (!ctx?.agentRunner) return llmString("tool_results.contextual.agent_unavailable")
		const prompt       = requiredStringArg(args.prompt, "prompt")
		const agent        = optionalStringArg(args.agent, "agent")
		const systemPrompt = optionalStringArg(args.system_prompt, "system_prompt")
		return ctx.agentRunner(prompt, { agent, systemPrompt })
	}

	if (name === "use_skill") {
		const skillName = requiredStringArg(args.name, "name")
		const skill = ctx?.skills?.find((s) => s.name === skillName)
		if (!skill) return llmString("tool_results.contextual.skill_not_found", { skill_name: skillName })
		return llmString("tool_results.contextual.skill_header", {
			skill_name: skill.name,
			content: skill.content,
		})
	}

	return null
}

function normalizeInputs(rawInputs: unknown): Record<string, string> | undefined {
	return normalizeTaskInputs(rawInputs)
}
