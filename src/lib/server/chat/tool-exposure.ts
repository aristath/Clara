import type OpenAI from "openai"
import { validateComicRequest } from "../tools/comic-strips"
import type { MCPServerConfig } from "$lib/types/settings"
import type { ToolCatalogItem } from "$lib/types/tools"
import { callMCPToolByRawName, getResolvedMcpTools, type MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease, MCPServerState } from "../integrations/mcp-pool"
import { llmString } from "../llm/strings"
import {
	callBuiltinTool,
	getBuiltinToolCatalog,
	getBuiltinToolDefinitions,
	type ToolContext,
	type ToolResult,
} from "../tools/registry"
import {
	advancedToolsEnabled,
	assertToolAllowed,
	filterToolsForProfile,
	type ToolPermissionScope,
} from "../tools/permissions"
import { splitExecutionArguments, normalizedExecutionArguments, executionResources } from "../tools/execution-policy"
import { reuseAcceptedToolJob } from "./tool-checkpoints"
import { currentUserId } from "../core/users"
import type { JobOwner } from "../tools/jobs/store"
import { workflowNames } from "../tools/workflows/spec"
import { builtinGroup, mcpGroup, type ToolGroup } from "./tool-groups"
import { WORKING_MEMORY_TOOLS } from "./working-memory"
import { autonomyRestAvailable } from "../tools/autonomy"
import { followUpAvailable } from "./follow-ups"
import { isShortcodeAllowed, normalizeToolPermissions } from "@clara/shared"
import type { RecipeSnapshot } from "../shortcodes/recipes"
import { inlineActionToolCorrection, inlineActionToolName } from "../shortcodes/tool-corrections"

const DISCOVERY_CONNECTION_TIMEOUT_MS = 1_000

interface ResolvedToolBinding {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	catalog: ToolCatalogItem
	parentId: string
	execute(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		invocationId?: string,
		messageId?: number,
		inlineAction?: boolean,
	): Promise<string | ToolResult>
}

export interface ToolExposure {
	visibleTools: () => OpenAI.Chat.ChatCompletionTool[]
	setInlineActions?: (recipes: readonly RecipeSnapshot[]) => void
	inlineActionCorrection?: (name: string) => ToolResult | undefined
	discoveryToolNames?: () => string[]
	availableDefinitions?: () => OpenAI.Chat.ChatCompletionTool[]
	permissionScope?: ToolPermissionScope
	/** Record model-authored native calls only; harness executions do not retain schemas. */
	completeStep?: (calledTools: readonly string[]) => void
	execute: (name: string, args: Record<string, unknown>) => Promise<string | ToolResult>
	isDiscoveryTool: (name: string) => boolean
	dispatch?: (
		name: string,
		args: Record<string, unknown>,
		callId: string,
		owner: Omit<JobOwner, "userId" | "profile"> & { recoveryJobIds?: string[]; maxContextBytes?: number },
	) => Promise<string | ToolResult>
}

export function createRunToolExposure(input: {
	toolContext?: ToolContext
	mcpLease: MCPPoolLease
	mcpServers: MCPServerConfig[]
	permissionScope?: ToolPermissionScope
	signal?: AbortSignal
}): ToolExposure {
	const discoveryNames = new Set(["tools_list"])
	const bindings = new Map<string, ResolvedToolBinding>()
	const discoveredTools = new Set<string>()
	const usedTools = new Set<string>()
	let inlineActions = new Map<string, RecipeSnapshot>()
	let advanced = advancedToolsEnabled(input.permissionScope)

	for (const binding of builtinBindings(
		{
			...input.toolContext,
			profile: input.permissionScope?.profile ?? input.toolContext?.profile,
			signal: input.signal ?? input.toolContext?.signal,
			modelFacing: true,
		},
		input.permissionScope,
		discoveryNames,
	)) {
		addBinding(bindings, binding)
	}
	const syncBuiltinBindings = () => {
		const enabled = advancedToolsEnabled(input.permissionScope)
		if (enabled === advanced) return
		advanced = enabled
		for (const [name, binding] of bindings) if (binding.catalog.source === "builtin") bindings.delete(name)
		for (const binding of builtinBindings(
			{
				...input.toolContext,
				profile: input.permissionScope?.profile ?? input.toolContext?.profile,
				signal: input.signal ?? input.toolContext?.signal,
				modelFacing: true,
			},
			input.permissionScope,
			discoveryNames,
		)) {
			addBinding(bindings, binding)
		}
	}

	const syncMcpBindings = (): void => {
		syncBuiltinBindings()
		for (const [name, binding] of bindings) {
			if (binding.catalog.source === "mcp") bindings.delete(name)
		}
		for (const binding of mcpBindings(
			input.mcpLease.handles(),
			input.mcpLease,
			input.permissionScope,
			input.signal,
		))
			addBinding(bindings, binding)
	}
	syncMcpBindings()

	const groupFor = (tool: ToolCatalogItem) =>
		tool.source === "mcp"
			? mcpGroup(input.mcpServers.find((server) => server.name === tool.serverName) ?? { name: tool.serverName! })
			: builtinGroup(tool.category)
	const permittedServers = () =>
		input.mcpServers.filter((server) => {
			const handle = input.mcpLease.handles().find((candidate) => candidate.name === server.name)
			if (handle) return [...bindings.values()].some((binding) => binding.catalog.serverName === server.name)
			if (!input.permissionScope) return true
			const profile = normalizeToolPermissions(input.permissionScope.settings.toolPermissions).profiles[
				input.permissionScope.profile
			]!
			if (profile.default === "allow") return true
			const prefix = `mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`.slice(0, 54)
			return Object.entries(profile.tools).some(([name, value]) => value === "allow" && name.startsWith(prefix))
		})
	const catalogue = (): ToolCatalogItem[] =>
		[...bindings.values()]
			.filter((binding) => !inlineActions.has(binding.name) && binding.name !== "chat_follow_up")
			.map((binding) => binding.catalog)
	const groups = (): ToolGroup[] => {
		const result = new Map<string, ToolGroup>()
		for (const tool of catalogue()) {
			const group = groupFor(tool)
			result.set(group.id, group)
		}
		for (const server of permittedServers()) {
			const group = mcpGroup(server)
			if (!result.has(group.id)) result.set(group.id, group)
		}
		return [...result.values()].sort((a, b) => a.id.localeCompare(b.id))
	}

	const exposure: ToolExposure = {
		permissionScope: input.permissionScope,
		setInlineActions: (recipes) => {
			inlineActions = new Map(
				recipes
					.filter(
						(s) =>
							!input.permissionScope ||
							isShortcodeAllowed(
								input.permissionScope.settings,
								input.permissionScope.profile,
								s.recipe.name,
							),
					)
					.map((snapshot) => [snapshot.recipe.name, snapshot]),
			)
		},
		inlineActionCorrection: (name) => {
			const element = inlineActionToolName(name)
			const snapshot = element ? inlineActions.get(element) : undefined
			return snapshot ? inlineActionToolCorrection(snapshot.recipe, name) : undefined
		},
		availableDefinitions: () => {
			syncMcpBindings()
			return [...bindings.values()].map((binding) => binding.definition)
		},
		completeStep: (calledTools) => {
			// These small working families stay together during lookup, repair and read-back.
			const workingGroups = new Set(
				calledTools.flatMap((name) => {
					const category = bindings.get(name)?.catalog.category
					return category && ["Memory", "Conversation memory"].includes(category) ? [category] : []
				}),
			)
			const retained = [
				...new Set([
					...calledTools,
					...[...bindings.values()]
						.filter((binding) => workingGroups.has(binding.catalog.category))
						.map((binding) => binding.name),
				]),
			]
			const definitions = retained.flatMap((name) => {
				if (inlineActions.has(name)) return []
				const binding = bindings.get(name)
				return binding ? [binding.definition] : []
			})
			for (const definition of filterToolsForProfile(definitions, input.permissionScope))
				if (definition.type === "function") usedTools.add(definition.function.name)
			if (calledTools.some((name) => discoveredTools.has(name))) discoveredTools.clear()
		},
		discoveryToolNames: () => [...discoveryNames],
		visibleTools: () => {
			syncMcpBindings()
			return [
				...createDiscoveryDefinitions(groups()),
				...[...bindings.values()]
					.filter(
						(binding) =>
							!inlineActions.has(binding.name) &&
							binding.name !== "chat_follow_up" &&
							(discoveredTools.has(binding.name) || usedTools.has(binding.name)),
					)
					.map((binding) => binding.definition),
			]
		},
		isDiscoveryTool: (name) => discoveryNames.has(name),
		dispatch: async (name, inputArgs, callId, owner) => {
			if (!discoveryNames.has(name)) assertToolAllowed(input.permissionScope, name)
			const { recoveryJobIds, maxContextBytes, ...jobOwner } = owner
			const { args, options } = splitExecutionArguments(inputArgs)
			if (discoveryNames.has(name)) {
				if (options.depends_on?.length) throw new Error("Discovery tools require an immediate wait result")
				return exposure.execute(name, args)
			}
			syncMcpBindings()
			if (!bindings.has(name) && name.startsWith("mcp__")) {
				for (const server of input.mcpServers) {
					if (!name.startsWith(`mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`)) continue
					await input.mcpLease.ensureConnected(server.name, { wait: true, signal: input.signal })
					syncMcpBindings()
				}
			}
			const binding = bindings.get(name)
			if (!binding) throw new Error(`Unknown or unavailable tool ${name}`)
			const normalized = normalizedExecutionArguments(binding.definition, args)
			if (name === "generate_comic_strip") validateComicRequest(normalized)
			if (
				[
					"tool_job_status",
					"tool_job_wait",
					"tool_job_cancel",
					"loop_results",
					"read_tool_result",
					...WORKING_MEMORY_TOOLS,
					"chat_read_file",
					"chat_write_file",
					"chat_list_files",
					"chat_search_files",
					"comic_strip_get",
				].includes(name)
			) {
				if (options.depends_on?.length) throw new Error("Job control tools require an immediate wait result")
				if (["tool_job_wait", "tool_job_cancel"].includes(name) && input.toolContext?.parentJobId) {
					const { getToolJobExecutor } = await import("../tools/jobs/service")
					getToolJobExecutor().store.assertNotAncestor(input.toolContext.parentJobId, normalized.job_id)
				}
				if (
					name === "read_tool_result" ||
					WORKING_MEMORY_TOOLS.some((tool) => tool === name) ||
					["chat_read_file", "chat_write_file", "chat_list_files", "chat_search_files"].includes(name)
				) {
					const result = await callBuiltinTool(name, normalized, {
						...input.toolContext,
						sessionId: owner.sessionId,
						signal: input.signal,
						maxResultBytes: maxContextBytes,
					})
					if (!result) throw new Error("Immediate memory or result tool is unavailable")
					return result
				}
				return binding.execute(normalized, input.signal)
			}
			const { dispatchToolJob, getToolJobExecutor, waitForToolJob } = await import("../tools/jobs/service")
			const accepted = recoveryJobIds?.length
				? reuseAcceptedToolJob(
						getToolJobExecutor().store,
						recoveryJobIds,
						owner.sessionId ?? "",
						currentUserId(),
						name,
						normalized,
					)
				: undefined
			if (accepted) {
				const jobId = accepted.data?.job_id
				return typeof jobId === "string" &&
					["queued", "running", "pending"].includes(String(accepted.data?.status))
					? waitForToolJob(jobId, input.signal)
					: accepted
			}
			const userId = currentUserId()
			return dispatchToolJob({
				name,
				args: normalized,
				callId,
				owner: {
					...jobOwner,
					userId,
					profile: input.permissionScope?.profile,
					parentJobId: input.toolContext?.parentJobId ?? owner.parentJobId,
					parentIteration: input.toolContext?.parentIteration ?? owner.parentIteration,
				},
				resources: executionResources(name, normalized, userId),
				dependencies: options.depends_on ?? [],
				signal: input.signal,
				execute:
					(!workflowNames.has(name) &&
						name !== "run_playbook" &&
						name !== "propose_identity_edit" &&
						name !== "generate_comic_strip") ||
					name === "set_status"
						? (signal) =>
								binding.execute(
									normalized,
									signal,
									`${owner.runId}:${callId}`,
									owner.messageId,
									owner.inlineAction,
								)
						: undefined,
			})
		},
		execute: async (name, args) => {
			syncBuiltinBindings()
			if (!discoveryNames.has(name)) assertToolAllowed(input.permissionScope, name)
			if (name === "tools_list") {
				syncMcpBindings()
				if (Object.keys(args).some((key) => key !== "group"))
					throw new Error("tools_list accepts only an optional group")
				if (args.group !== undefined && (typeof args.group !== "string" || !args.group.trim()))
					throw new Error("Tool group must be a nonempty string")
				const group = typeof args.group === "string" ? args.group.trim() : undefined
				const availableGroups = groups()
				if (group === undefined) return JSON.stringify({ status: "groups", groups: availableGroups })
				if (!availableGroups.some((candidate) => candidate.id === group))
					return JSON.stringify({ status: "unknown_group", group, groups: availableGroups, tools: [] })
				const servers = permittedServers().filter((server) => mcpGroup(server).id === group)
				const connections = await Promise.allSettled(
					servers.map(async (server) => {
						if (!input.mcpLease.handles().some((handle) => handle.name === server.name))
							await input.mcpLease.ensureConnected(server.name, {
								signal: input.signal,
								timeoutMs: DISCOVERY_CONNECTION_TIMEOUT_MS,
							})
					}),
				)
				input.signal?.throwIfAborted()
				syncMcpBindings()
				const matches = catalogue().filter((tool) => groupFor(tool).id === group)
				discoveredTools.clear()
				for (const tool of matches) discoveredTools.add(tool.name)
				const unavailableSources = servers.flatMap((server, index) => {
					const state = stateFor(input.mcpLease, server.name)
					if (connections[index].status === "fulfilled" && state.status === "available") return []
					return [
						{
							name: server.name,
							...publicState(state),
							...(connections[index].status === "rejected"
								? { status: "unavailable", reason: "connection_failed" }
								: {}),
						},
					]
				})
				return JSON.stringify({
					group,
					status: unavailableSources.length ? (matches.length ? "partial" : "unavailable") : "listed",
					complete: unavailableSources.length === 0,
					tools: matches.map((tool) => ({
						...tool,
						description: tool.description.slice(0, 500),
						parent: bindings.get(tool.name)!.parentId,
					})),
					unavailable_sources: unavailableSources,
				})
			}

			let binding = bindings.get(name)
			if (!binding && name.startsWith("mcp__")) {
				const likelyServers = input.mcpServers.filter((server) =>
					name.startsWith(`mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`),
				)
				for (const server of likelyServers) {
					await input.mcpLease.ensureConnected(server.name, { wait: true, signal: input.signal })
					syncMcpBindings()
					binding = bindings.get(name)
					if (binding) break
				}
			}
			if (!binding) throw new Error(llmString("tool_errors.capability.unknown_tool", { tool: name }))
			return await binding.execute(args)
		},
	}
	return exposure
}

function createDiscoveryDefinitions(groups: ToolGroup[]): OpenAI.Chat.ChatCompletionTool[] {
	return [
		{
			type: "function",
			function: {
				name: "tools_list",
				description: llmString("tools.tools_list.description", {
					groups:
						groups.map((group) => `- ${JSON.stringify(group.id)}: ${group.description}`).join("\n") ||
						"(No permitted groups.)",
				}),
				parameters: {
					type: "object",
					properties: {
						group: {
							type: "string",
							minLength: 1,
							...(groups.length ? { enum: groups.map((group) => group.id) } : {}),
							description: llmString("tools.tools_list.parameters.group.description"),
						},
					},
					additionalProperties: false,
				},
			},
		},
	]
}

function builtinBindings(
	context: ToolContext | undefined,
	scope: ToolPermissionScope | undefined,
	discoveryNames: ReadonlySet<string>,
): ResolvedToolBinding[] {
	const definitions = filterToolsForProfile(getBuiltinToolDefinitions(context), scope).filter(
		(tool) =>
			tool.type !== "function" ||
			((tool.function.name !== "autonomy_rest" ||
				autonomyRestAvailable(context?.sessionId ?? scope?.sessionId)) &&
				(tool.function.name !== "chat_follow_up" || followUpAvailable(context?.sessionId ?? scope?.sessionId))),
	)
	const catalogByName = new Map(getBuiltinToolCatalog(context).map((item) => [item.name, item]))
	return definitions.flatMap((definition) => {
		if (definition.type !== "function") return []
		const name = definition.function.name
		if (name.startsWith("mcp__") || discoveryNames.has(name)) {
			throw new Error(`Reserved builtin tool name: ${name}`)
		}
		const catalog = catalogByName.get(name)
		if (!catalog) throw new Error(`Builtin tool catalog is missing ${name}`)
		return [
			{
				name,
				definition,
				catalog: { ...catalog, descriptionSource: "clara" },
				parentId: `core:${builtinGroup(catalog.category).id}`,
				execute: async (
					args: Record<string, unknown>,
					signal?: AbortSignal,
					invocationId?: string,
					messageId?: number,
					inlineAction?: boolean,
				) => {
					assertToolAllowed(scope, name)
					const result = await callBuiltinTool(name, args, {
						...context,
						signal: signal ?? context?.signal,
						invocationId,
						messageId,
						inlineAction,
					})
					if (result === null)
						throw new Error(llmString("tool_errors.capability.unknown_tool", { tool: name }))
					return result
				},
			},
		]
	})
}

function mcpBindings(
	handles: MCPClientHandle[],
	lease: MCPPoolLease,
	scope: ToolPermissionScope | undefined,
	signal: AbortSignal | undefined,
): ResolvedToolBinding[] {
	const resolvedTools = getResolvedMcpTools(handles)
	const allowedNames = new Set(
		filterToolsForProfile(
			resolvedTools.map((tool) => tool.definition),
			scope,
		).flatMap((definition) => (definition.type === "function" ? [definition.function.name] : [])),
	)
	return resolvedTools
		.filter((tool) => allowedNames.has(tool.name))
		.map((tool) =>
			bindingForMcp(tool.name, tool.definition, tool.catalog, lease, tool.handle.name, tool.rawToolName, signal),
		)
}

function bindingForMcp(
	name: string,
	definition: OpenAI.Chat.ChatCompletionTool,
	catalog: ToolCatalogItem,
	lease: MCPPoolLease,
	serverName: string,
	rawToolName: string,
	signal: AbortSignal | undefined,
): ResolvedToolBinding {
	return {
		name,
		definition,
		catalog,
		parentId: `mcp:${catalog.serverName}`,
		execute: async (args, executionSignal) => {
			const handle =
				lease.handles().find((candidate) => candidate.name === serverName) ??
				(await lease.ensureConnected(serverName, { wait: true, signal: executionSignal ?? signal }))
			if (!handle) throw new Error(`MCP server '${serverName}' is reconnecting`)
			return callMCPToolByRawName(handle, rawToolName, args, name)
		},
	}
}

function addBinding(bindings: Map<string, ResolvedToolBinding>, binding: ResolvedToolBinding): void {
	if (bindings.has(binding.name)) throw new Error(`Duplicate model tool name: ${binding.name}`)
	bindings.set(binding.name, binding)
}

function stateFor(lease: MCPPoolLease, serverName: string): MCPServerState {
	return (
		lease.states().find((state) => state.name === serverName) ?? {
			name: serverName,
			status: "unavailable",
			reason: "connection_failed",
		}
	)
}

function publicState(state: MCPServerState): Pick<MCPServerState, "status" | "reason" | "lastAttemptAt"> {
	return {
		status: state.status,
		...(state.reason ? { reason: state.reason } : {}),
		...(state.lastAttemptAt ? { lastAttemptAt: state.lastAttemptAt } : {}),
	}
}
