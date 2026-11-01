import type OpenAI from "openai"
import { coreSoul, isInnerProfile, soulView, soulVoiceModes, type SoulVoice } from "@clara/shared"
import { readIdentity, saveIdentity, saveSoulDefinition, IdentityConflictError } from "../core/identity"
import { currentUserId } from "../core/users"
import { CLARA_SCOPE_ID } from "../core/paths"
import { proposedSoul, soulChanges } from "../soul/proposal"
import { llmString } from "../llm/strings"
import { isolatedAgent } from "./isolated-agent"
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
				additionalProperties: false,
				properties: {
					key: { type: "string", enum: identityKeys, description: "" },
					modules: {
						type: "array",
						items: { type: "string" },
						minItems: 1,
						uniqueItems: true,
						description: "",
					},
				},
				required: ["key"],
			},
		},
	})

	const prompt = { type: "string", description: "" }
	const effort = {
		type: "string",
		description: "",
		...(ctx?.reasoningLevels?.length ? { enum: ctx.reasoningLevels } : {}),
	}
	const agentParameters = {
		type: "object",
		required: ["prompt"],
		properties: { prompt, agent: { type: "string", description: "" }, reasoning_effort: effort },
	}
	result.push(
		{ type: "function", function: { name: "spawn_agent", description: "", parameters: agentParameters } },
		{
			type: "function",
			function: {
				name: "consult_magi",
				description: "",
				parameters: {
					type: "object",
					required: ["prompt"],
					properties: { prompt, reasoning_effort: effort },
				},
			},
		},
	)
	if (ctx?.agentRunner) {
		result.push({
			type: "function",
			function: {
				name: "spawn_clara_agent",
				description: "",
				parameters: {
					...agentParameters,
					properties: { ...agentParameters.properties, system_prompt: { type: "string", description: "" } },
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
		if (key === "user") {
			if (args.modules !== undefined) throw new Error("modules applies only to SOUL")
			return { ok: true, text: "Your USER document.", data: { key, content: identity?.content ?? "" } }
		}
		const view = soulView(identity?.soulDefinition ?? coreSoul(identity?.content ?? ""), callerVoice(ctx))
		const available = Object.keys(view.modules)
		if (
			args.modules !== undefined &&
			(!Array.isArray(args.modules) ||
				!args.modules.length ||
				args.modules.some((name: unknown) => typeof name !== "string" || !Object.hasOwn(view.modules, name)) ||
				new Set(args.modules).size !== args.modules.length)
		)
			throw new Error(`modules must select distinct names from your SOUL: ${available.join(", ")}`)
		const selected = args.modules as string[] | undefined
		return {
			ok: true,
			text: selected
				? "Your selected SOUL modules. You can propose changes directly with propose_identity_edit; omitted modules stay unchanged."
				: 'Your SOUL module names and ordering. To read module text, call read_identity with modules, for example {"key":"soul","modules":["SOUL-CREATIVITY.md"]}. Reading is optional when you already have the text you need in context.',
			data: {
				key,
				modules: selected ? Object.fromEntries(selected.map((name) => [name, view.modules[name]])) : available,
				compositions: view.compositions,
			},
		}
	}
	if (name === "spawn_agent") return isolatedAgent(args, ctx?.signal)
	if (name === "consult_magi") {
		const { runMagiJob } = await import("./workflows/runtime")
		return runMagiJob(requiredStringArg(args.prompt, "prompt"), {
			signal: ctx?.signal,
			profile: ctx?.profile,
			parentSessionId: ctx?.sessionId,
			parentJobId: ctx?.parentJobId,
			parentIteration: ctx?.parentIteration,
			reasoningEffort: optionalStringArg(args.reasoning_effort, "reasoning_effort"),
		})
	}
	if (name === "spawn_clara_agent") {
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
				if (definition) await saveSoulDefinition(definition, original?.version ?? 0)
				else await saveIdentity(target, content!, original?.version ?? 0)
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
