import type OpenAI from "openai"
import { readIdentity, saveIdentity, IdentityConflictError } from "../core/identity"
import { currentUserId } from "../core/users"
import { llmString } from "../llm/strings"
import { optionalStringArg, requiredStringArg, type ToolContext, type ToolResult } from "./types"

export function getContextualToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const result: OpenAI.Chat.ChatCompletionTool[] = []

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
						reasoning_effort: {
							type: "string",
							...(ctx.reasoningLevels?.length ? { enum: ctx.reasoningLevels } : {}),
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
		result.push({
			type: "function",
			function: {
				name: "propose_identity_edit",
				description: "",
				parameters: {
					type: "object",
					properties: {
						key: { type: "string", enum: ["soul", "user"], description: "" },
						content: { type: "string", description: "" },
						rationale: { type: "string", description: "" },
					},
					required: ["key", "content", "rationale"],
				},
			},
		})
	}

	const skills = ctx?.skills ?? []
	if (skills.length > 0) {
		result.push({
			type: "function",
			function: {
				name: "load_skill",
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
	ctx?: ToolContext,
): Promise<string | ToolResult | null> {
	if (name === "spawn_agent") {
		if (!ctx?.agentRunner) return { ok: false, text: llmString("tool_results.contextual.agent_unavailable") }
		const prompt = requiredStringArg(args.prompt, "prompt")
		const agent = optionalStringArg(args.agent, "agent")
		const systemPrompt = optionalStringArg(args.system_prompt, "system_prompt")
		const reasoningEffort = optionalStringArg(args.reasoning_effort, "reasoning_effort")
		return ctx.agentRunner(prompt, {
			agent,
			systemPrompt,
			...(reasoningEffort ? { reasoningEffort } : {}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		})
	}

	if (name === "load_skill") {
		const skillName = requiredStringArg(args.name, "name")
		const skill = ctx?.skills?.find((s) => s.name === skillName)
		if (!skill)
			return { ok: false, text: llmString("tool_results.contextual.skill_not_found", { skill_name: skillName }) }
		return llmString("tool_results.contextual.skill_header", {
			skill_name: skill.name,
			content: skill.content,
		})
	}

	if (name === "propose_identity_edit") {
		if (!ctx?.agentRunner) return { ok: false, text: llmString("tool_results.identity.review_unavailable") }
		const key = requiredStringArg(args.key, "key")
		// Accept old saved calls only within the owning profile.
		const target =
			key === "soul" || key === "clara" ? "soul" : key === "user" || key === currentUserId() ? "user" : null
		if (!target)
			return {
				ok: false,
				text: "Choose soul or user for the active profile; another profile's identity cannot be edited here.",
			}
		const original = readIdentity(target)
		const content = requiredStringArg(args.content, "content")
		const rationale = requiredStringArg(args.rationale, "rationale")
		const proposal = llmString("identity.magi_proposal", {
			key,
			rationale,
			current: original?.content ?? "(empty — no identity set yet)",
			proposed: content,
		})
		const verdict = await ctx.agentRunner(proposal, {
			agent: "magi",
			...(ctx.signal ? { signal: ctx.signal } : {}),
		})
		const decision = [...verdict.matchAll(/CONSENSUS:\s*(approve|reject|error)/gi)].at(-1)?.[1]?.toLowerCase()
		if (decision === "approve") {
			try {
				saveIdentity(target, content, original?.version ?? 0)
			} catch (error) {
				if (!(error instanceof IdentityConflictError)) throw error
				return { ok: false, text: error.message, data: { decision: "outdated", proposed_content: content } }
			}
			return llmString("tool_results.identity.approved", { key, verdict })
		}
		return {
			ok: false,
			text: llmString("tool_results.identity.rejected", { verdict }),
			data: { verdict, decision: decision ?? "error" },
		}
	}

	return null
}
