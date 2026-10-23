import type OpenAI from "openai"
import { coreSoul, isInnerProfile, soulView, soulVoiceModes, type SoulVoice } from "@clara/shared"
import { readIdentity, saveIdentity, saveSoulDefinition, IdentityConflictError } from "../core/identity"
import { currentUserId } from "../core/users"
import { CLARA_SCOPE_ID } from "../core/paths"
import { proposedSoul, soulChanges } from "../soul/proposal"
import { llmString } from "../llm/strings"
import { optionalStringArg, requiredStringArg, type ToolContext, type ToolResult } from "./types"

const callerVoice = (ctx?: ToolContext): SoulVoice =>
	isInnerProfile(ctx?.profile) || currentUserId() === CLARA_SCOPE_ID ? "subconscious" : "front"

export function getContextualToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const result: OpenAI.Chat.ChatCompletionTool[] = []
	const identityKeys = callerVoice(ctx) === "subconscious" ? ["soul"] : ["soul", "user"]
	result.push({
		type: "function",
		function: {
			name: "read_identity",
			description: "",
			parameters: {
				type: "object",
				properties: { key: { type: "string", enum: identityKeys, description: "" } },
				required: ["key"],
			},
		},
	})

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
						key: { type: "string", enum: identityKeys, description: "" },
						content: { type: "string", description: "" },
						expected_version: { type: "integer", minimum: 0, description: "" },
						modules: {
							type: "object",
							additionalProperties: { type: ["string", "null"] },
							description: "",
						},
						compositions: {
							type: "object",
							properties: Object.fromEntries(
								soulVoiceModes(callerVoice(ctx)).map((mode) => [
									mode,
									{ type: "array", items: { type: "string" } },
								]),
							),
							additionalProperties: false,
							description: "",
						},
						rationale: { type: "string", description: "" },
					},
					required: ["key", "rationale"],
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
	if (name === "read_identity") {
		const key = requiredStringArg(args.key, "key")
		if (key !== "soul" && key !== "user") throw new Error("Choose soul or user for the active profile")
		if (key === "user" && callerVoice(ctx) === "subconscious")
			return {
				ok: false,
				text: "Private thinking has its own SOUL modules, not another profile's USER document.",
			}
		const identity = readIdentity(key)
		return {
			ok: true,
			text:
				key === "soul"
					? "Your own SOUL modules and ordered context compositions. Use these logical filenames when proposing edits; the runtime keeps the two voices separate."
					: "Your USER document.",
			data: {
				key,
				version: identity?.version ?? 0,
				...(key === "soul"
					? soulView(identity?.soulDefinition ?? coreSoul(identity?.content ?? ""), callerVoice(ctx))
					: { content: identity?.content ?? "" }),
			},
		}
	}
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
		const target = key === "soul" || key === "user" ? key : null
		if (!target)
			return {
				ok: false,
				text: "Choose soul or user for the active profile; another profile's identity cannot be edited here.",
			}
		if (target === "user" && callerVoice(ctx) === "subconscious")
			return { ok: false, text: "Private thinking can propose SOUL changes, not USER changes." }
		const original = readIdentity(target)
		const rationale = requiredStringArg(args.rationale, "rationale")
		const modular = args.modules !== undefined || args.compositions !== undefined
		if (
			(args.expected_version !== undefined || modular) &&
			(!Number.isSafeInteger(args.expected_version) || (args.expected_version as number) < 0)
		)
			throw new Error("Read read_identity first and pass its version as expected_version")
		if (args.expected_version !== undefined && args.expected_version !== (original?.version ?? 0))
			return { ok: false, text: new IdentityConflictError().message, data: { decision: "outdated" } }
		if (target === "user" && modular) throw new Error("USER uses content; modules/compositions apply only to SOUL")
		const voice = callerVoice(ctx)
		const definition = target === "soul" ? proposedSoul(original, args, voice) : undefined
		const content = target === "user" ? requiredStringArg(args.content, "content") : undefined
		const currentSoul = soulView(original?.soulDefinition ?? coreSoul(original?.content ?? ""), voice)
		const proposedView = definition ? soulView(definition, voice) : undefined
		const proposal = llmString("identity.magi_proposal", {
			key,
			rationale,
			changes: definition ? soulChanges(currentSoul, proposedView!) : "USER document replacement",
			current: definition ? JSON.stringify(currentSoul, null, 2) : (original?.content ?? "(empty)"),
			proposed: definition ? JSON.stringify(proposedView, null, 2) : content,
		})
		const verdict = await ctx.agentRunner(proposal, {
			agent: "magi",
			...(ctx.signal ? { signal: ctx.signal } : {}),
		})
		ctx.signal?.throwIfAborted()
		const decision = [...verdict.matchAll(/CONSENSUS:\s*(approve|reject|error)/gi)].at(-1)?.[1]?.toLowerCase()
		if (decision === "approve") {
			try {
				if (definition) saveSoulDefinition(definition, original?.version ?? 0)
				else saveIdentity(target, content!, original?.version ?? 0)
			} catch (error) {
				if (!(error instanceof IdentityConflictError)) throw error
				return {
					ok: false,
					text: error.message,
					data: {
						decision: "outdated",
						...(definition ? { proposed_soul: proposedView } : { proposed_content: content }),
					},
				}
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
