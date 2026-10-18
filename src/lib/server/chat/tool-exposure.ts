import type OpenAI from "openai"
import { prepareComicGoal } from "../tools/comic-strips"
import type { MCPServerConfig } from "$lib/types/settings"
import type { ToolCatalogItem } from "$lib/types/tools"
import { callMCPToolByRawName, getResolvedMcpTools, type MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease, MCPServerState } from "../integrations/mcp-pool"
import { llmString, maybeLlmString } from "../llm/strings"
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
import {
	executionDefinition,
	splitExecutionArguments,
	normalizedExecutionArguments,
	resolveExecutionMode,
	executionResources,
} from "../tools/execution-policy"
import { reuseAcceptedToolJob } from "./tool-checkpoints"
import { currentUserId } from "../core/users"
import type { JobOwner } from "../tools/jobs/store"
import { workflowNames } from "../tools/workflows/spec"
import { isToolAllowed, normalizeToolPermissions } from "@clara/shared"
import { explicitToolNames, searchToolCatalog } from "./tool-search"
import { getSessionGoal, GOAL_TOOL_NAMES, GOAL_BOOKKEEPING_TOOLS } from "./goals"
import { WORKING_MEMORY_TOOLS } from "./working-memory"

const DISCOVERY_TOOL_NAMES = ["tool_search", "capability_groups", "capability_tools", "capability_tool_reveal"] as const
const DISCOVERY_TOOL_NAME_SET = new Set<string>(DISCOVERY_TOOL_NAMES)
const DISCOVERY_CONNECTION_TIMEOUT_MS = 1_000

interface ResolvedToolBinding {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	catalog: ToolCatalogItem
	parentId: string
	execute(args: Record<string, unknown>, signal?: AbortSignal, invocationId?: string): Promise<string | ToolResult>
}

interface CapabilityGroup {
	id: string
	title: string
	description: string
	source: "core" | "mcp"
	status: "available" | "connecting" | "unavailable"
	reason?: MCPServerState["reason"]
	lastAttemptAt?: number
}

export interface ToolExposure {
	visibleTools: () => OpenAI.Chat.ChatCompletionTool[]
	availableToolNames?: () => string[]
	availableDefinitions?: () => OpenAI.Chat.ChatCompletionTool[]
	/** Expire unused discoveries only after a model turn has completed, retaining invoked tools. */
	completeStep?: (calledTools: readonly string[]) => void
	prepareCommonTools?: () => Promise<void>
	execute: (name: string, args: Record<string, unknown>) => Promise<string | ToolResult>
	isDiscoveryTool: (name: string) => boolean
	dispatch?: (
		name: string,
		args: Record<string, unknown>,
		callId: string,
		owner: Omit<JobOwner, "userId" | "profile"> & { recoveryJobIds?: string[]; maxContextBytes?: number },
	) => Promise<string | ToolResult>
}

export function toolInventoryMessage(exposure: ToolExposure): OpenAI.Chat.ChatCompletionSystemMessageParam {
	return {
		role: "system",
		name: "available_tools",
		content: llmString("system.available_tool_names", {
			names_json: JSON.stringify(exposure.availableToolNames?.() ?? []),
		}),
	}
}

export function createRunToolExposure(input: {
	/** Only chat runtimes with the shortcode interpreter preload recipe management. */
	shortcodesEnabled?: boolean
	toolContext?: ToolContext
	mcpLease: MCPPoolLease
	mcpServers: MCPServerConfig[]
	permissionScope?: ToolPermissionScope
	signal?: AbortSignal
}): ToolExposure {
	const discoveryDefinitions = createDiscoveryDefinitions()
	const bindings = new Map<string, ResolvedToolBinding>()
	const discoveredTools = new Set<string>()
	const usedTools = new Set<string>()
	const commonTools = new Set(
		input.permissionScope
			? normalizeToolPermissions(input.permissionScope.settings.toolPermissions).profiles[
					input.permissionScope.profile
				]?.common
			: [],
	)
	if (input.shortcodesEnabled) commonTools.add("shortcode_recipes")
	const builtinParentIds = new Set<string>()
	if (input.toolContext?.sessionId)
		for (const name of [
			...GOAL_TOOL_NAMES,
			...WORKING_MEMORY_TOOLS,
			"chat_read_file",
			"chat_write_file",
			"chat_list_files",
			"chat_search_files",
			"scratchpad_read",
			"scratchpad_write",
			"scratchpad_list",
			"read_tool_result",
		])
			commonTools.add(name)
	let advanced = advancedToolsEnabled(input.permissionScope)

	for (const binding of builtinBindings(
		{
			...input.toolContext,
			profile: input.permissionScope?.profile ?? input.toolContext?.profile,
			signal: input.signal ?? input.toolContext?.signal,
			modelFacing: true,
		},
		input.permissionScope,
	)) {
		addBinding(bindings, binding)
		builtinParentIds.add(binding.parentId)
	}
	const syncBuiltinBindings = () => {
		const enabled = advancedToolsEnabled(input.permissionScope)
		if (enabled === advanced) return
		advanced = enabled
		for (const [name, binding] of bindings) if (binding.catalog.source === "builtin") bindings.delete(name)
		builtinParentIds.clear()
		for (const binding of builtinBindings(
			{
				...input.toolContext,
				profile: input.permissionScope?.profile ?? input.toolContext?.profile,
				signal: input.signal ?? input.toolContext?.signal,
				modelFacing: true,
			},
			input.permissionScope,
		)) {
			addBinding(bindings, binding)
			builtinParentIds.add(binding.parentId)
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

	const ensureMcpParent = async (parentId: string): Promise<MCPServerState | null> => {
		if (!parentId.startsWith("mcp:")) return null
		const serverName = parentId.slice("mcp:".length)
		if (!input.mcpServers.some((server) => server.name === serverName)) return null
		let state = stateFor(input.mcpLease, serverName)
		if (state.status !== "available") {
			await input.mcpLease.ensureConnected(serverName)
			state = stateFor(input.mcpLease, serverName)
		}
		// The pool reconnects independently of assistant runs. Its live handle may
		// have changed even when the state was already available.
		syncMcpBindings()
		return state
	}

	const exposure: ToolExposure = {
		availableDefinitions: () => {
			syncMcpBindings()
			return [...bindings.values()].map((binding) => executionDefinition(binding.definition))
		},
		completeStep: (calledTools) => {
			const definitions = calledTools.flatMap((name) => {
				const binding = bindings.get(name)
				return binding ? [binding.definition] : []
			})
			for (const definition of filterToolsForProfile(definitions, input.permissionScope))
				if (definition.type === "function") usedTools.add(definition.function.name)
			if (calledTools.some((name) => discoveredTools.has(name))) discoveredTools.clear()
		},
		prepareCommonTools: async () => {
			const names = [...commonTools].filter(
				(name) =>
					!input.permissionScope ||
					isToolAllowed(input.permissionScope.settings, input.permissionScope.profile, name),
			)
			await Promise.allSettled(
				input.mcpServers
					.filter((server) => {
						// Hashed model tool names retain at most 54 characters before their suffix.
						const prefix = `mcp__${server.name}__`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 54)
						return names.some((name) => name.startsWith(prefix))
					})
					.filter((server) => !input.mcpLease.handles().some((handle) => handle.name === server.name))
					.map((server) =>
						input.mcpLease.ensureConnected(server.name, {
							signal: input.signal,
							timeoutMs: DISCOVERY_CONNECTION_TIMEOUT_MS,
						}),
					),
			)
			input.signal?.throwIfAborted()
			syncMcpBindings()
		},
		availableToolNames: () => {
			syncMcpBindings()
			return ["tool_search", ...bindings.keys()].sort()
		},
		visibleTools: () => {
			syncMcpBindings()
			return [
				...discoveryDefinitions,
				...[...bindings.values()]
					.filter(
						(binding) =>
							commonTools.has(binding.name) ||
							discoveredTools.has(binding.name) ||
							usedTools.has(binding.name),
					)
					.map((binding) => executionDefinition(binding.definition)),
			]
		},
		isDiscoveryTool: (name) => DISCOVERY_TOOL_NAME_SET.has(name),
		dispatch: async (name, inputArgs, callId, owner) => {
			if (!DISCOVERY_TOOL_NAME_SET.has(name)) assertToolAllowed(input.permissionScope, name)
			const { recoveryJobIds, maxContextBytes, ...jobOwner } = owner
			const { args, options } = splitExecutionArguments(inputArgs)
			if (DISCOVERY_TOOL_NAME_SET.has(name)) {
				if (options.mode === "async" || options.depends_on?.length)
					throw new Error("Discovery tools require an immediate wait result")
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
			usedTools.add(name)
			const normalized = normalizedExecutionArguments(binding.definition, args)
			if (GOAL_TOOL_NAMES.has(name)) {
				if (options.mode === "async" || options.depends_on?.length)
					throw new Error("Goal tools require an immediate wait result")
				const result = await callBuiltinTool(name, normalized, {
					...input.toolContext,
					sessionId: owner.sessionId,
					signal: input.signal,
					goalCallId: `${owner.runId}:${callId}`,
					goalContinuation: owner.continuation,
					modelFacing: true,
				})
				if (!result) throw new Error("Goal tool is unavailable")
				return result
			}
			if (name === "generate_comic_strip") prepareComicGoal(normalized, owner.sessionId, callId)
			const goal = getSessionGoal(owner.sessionId)
			if (goal?.status === "paused" && !GOAL_BOOKKEEPING_TOOLS.has(name))
				throw new Error("This conversation's goal is paused. Resume or cancel it before starting more work.")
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
				if (options.mode === "async" || options.depends_on?.length)
					throw new Error("Job control tools require an immediate wait result")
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
			const mode = resolveExecutionMode(name, normalized, options)
			const { dispatchToolJob, getToolJobExecutor } = await import("../tools/jobs/service")
			const accepted = recoveryJobIds?.length
				? reuseAcceptedToolJob(
						getToolJobExecutor().store,
						recoveryJobIds,
						owner.sessionId ?? "",
						currentUserId(),
						name,
						normalized,
						goal ?? undefined,
					)
				: undefined
			if (accepted) return accepted
			const userId = currentUserId()
			return dispatchToolJob({
				name,
				args: normalized,
				callId,
				mode,
				owner: {
					...jobOwner,
					goalId:
						goal && !["completed", "cancelled"].includes(goal.status) && !GOAL_BOOKKEEPING_TOOLS.has(name)
							? goal.id
							: undefined,
					userId,
					profile: input.permissionScope?.profile,
					parentJobId: input.toolContext?.parentJobId ?? owner.parentJobId,
					parentIteration: input.toolContext?.parentIteration ?? owner.parentIteration,
				},
				resources: executionResources(name, normalized, userId),
				dependencies: options.depends_on ?? [],
				signal: input.signal,
				execute:
					(mode === "wait" &&
						!workflowNames.has(name) &&
						name !== "run_playbook" &&
						name !== "propose_identity_edit" &&
						name !== "generate_comic_strip") ||
					name === "set_status"
						? (signal) => binding.execute(normalized, signal, `${owner.runId}:${callId}`)
						: undefined,
			})
		},
		execute: async (name, args) => {
			syncBuiltinBindings()
			if (!DISCOVERY_TOOL_NAME_SET.has(name)) assertToolAllowed(input.permissionScope, name)
			if (name === "tool_search") {
				const query = requiredString(args.query, "tool_errors.capability.search_query_required")
				const limit = args.limit === undefined ? 5 : args.limit
				if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10)
					throw new Error("Tool search limit must be an integer from 1 to 10")
				const identifiers = explicitToolNames(query)
				const serverCatalog = input.mcpServers.map((server) => ({
					name: server.name,
					description: server.description ?? "",
					category: server.title ?? server.name,
					source: "mcp" as const,
					serverName: server.name,
				}))
				const servers = identifiers.length
					? serverCatalog.filter(
							(server) =>
								server.name.toLowerCase() === query.trim().toLowerCase() ||
								identifiers.some((name) =>
									name.startsWith(
										`mcp__${server.name}__`
											.replace(/[^a-zA-Z0-9_-]/g, "_")
											.toLowerCase()
											.slice(0, 54),
									),
								),
						)
					: searchToolCatalog(serverCatalog, query, limit)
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
				const failedConnections = new Set(
					servers.filter((_, index) => connections[index].status === "rejected").map((server) => server.name),
				)
				syncMcpBindings()
				const requested = new Set([...identifiers, query.trim().toLowerCase()])
				const namedTools = [
					...getBuiltinToolCatalog({ ...input.toolContext, modelFacing: true }),
					...getResolvedMcpTools(input.mcpLease.handles()).map((tool) => tool.catalog),
				].filter((tool) => requested.has(tool.name.toLowerCase()))
				const candidates = searchToolCatalog(
					namedTools.length ? namedTools : [...bindings.values()].map((binding) => binding.catalog),
					query,
					limit,
				)
				const matches = candidates.filter((tool) => bindings.has(tool.name))
				discoveredTools.clear()
				for (const tool of matches) discoveredTools.add(tool.name)
				const unavailableTools = candidates.flatMap((tool) => {
					if (bindings.has(tool.name)) return []
					try {
						assertToolAllowed(input.permissionScope, tool.name)
						return []
					} catch (error) {
						return [{ name: tool.name, reason: error instanceof Error ? error.message : String(error) }]
					}
				})
				const unavailableSources = servers
					.filter(
						(server) =>
							failedConnections.has(server.name) ||
							stateFor(input.mcpLease, server.name).status !== "available",
					)
					.map((server) => ({
						name: server.name,
						...publicState(stateFor(input.mcpLease, server.name)),
						...(failedConnections.has(server.name)
							? { status: "unavailable", reason: "connection_failed" }
							: {}),
					}))
				return JSON.stringify({
					query,
					status: matches.length
						? "matched"
						: unavailableTools.length || unavailableSources.length
							? "unavailable"
							: "no_match",
					unavailable_tools: unavailableTools,
					tools: matches.map((tool) => ({
						...tool,
						description: tool.description.slice(0, 500),
						parent: bindings.get(tool.name)!.parentId,
					})),
					unavailable_sources: unavailableSources,
				})
			}
			if (name === "capability_groups") {
				syncMcpBindings()
				return JSON.stringify({
					groups: capabilityGroups(bindings, builtinParentIds, input.mcpServers, input.mcpLease),
				})
			}
			if (name === "capability_tools") {
				const parent = requiredString(args.parent, "tool_errors.capability.parent_required")
				const state = await ensureMcpParent(parent)
				assertKnownParent(parent, bindings, builtinParentIds, input.mcpServers)
				if (state && state.status !== "available") {
					return JSON.stringify({ parent, ...publicState(state), tools: [] })
				}
				return JSON.stringify({
					parent,
					status: "available",
					tools: [...bindings.values()]
						.filter((binding) => binding.parentId === parent)
						.map(({ catalog }) => ({
							name: catalog.name,
							description: catalog.description,
							descriptionSource: catalog.descriptionSource ?? "clara",
						})),
				})
			}
			if (name === "capability_tool_reveal") {
				const parent = requiredString(args.parent, "tool_errors.capability.parent_required")
				const tool = requiredString(args.tool, "tool_errors.capability.tool_required")
				const state = await ensureMcpParent(parent)
				assertKnownParent(parent, bindings, builtinParentIds, input.mcpServers)
				if (state && state.status !== "available") {
					return JSON.stringify({ parent, tool, revealed: false, ...publicState(state) })
				}
				const binding = bindings.get(tool)
				if (binding?.parentId !== parent) {
					throw new Error(llmString("tool_errors.capability.tool_unavailable", { parent, tool }))
				}
				discoveredTools.clear()
				discoveredTools.add(tool)
				return JSON.stringify({
					parent,
					tool,
					revealed: true,
					status: "available",
					definition: binding.definition,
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
			usedTools.add(name)
			return await binding.execute(args)
		},
	}
	return exposure
}

function createDiscoveryDefinitions(): OpenAI.Chat.ChatCompletionTool[] {
	return [
		{
			type: "function",
			function: {
				name: "tool_search",
				description: llmString("tools.tool_search.description"),
				parameters: {
					type: "object",
					properties: {
						query: {
							type: "string",
							minLength: 1,
							maxLength: 2048,
							description: llmString("tools.tool_search.parameters.query.description"),
						},
						limit: {
							type: "integer",
							minimum: 1,
							maximum: 10,
							default: 5,
							description: llmString("tools.tool_search.parameters.limit.description"),
						},
					},
					required: ["query"],
					additionalProperties: false,
				},
			},
		},
	]
}

function builtinBindings(
	context: ToolContext | undefined,
	scope: ToolPermissionScope | undefined,
): ResolvedToolBinding[] {
	const definitions = filterToolsForProfile(getBuiltinToolDefinitions(context), scope)
	const catalogByName = new Map(getBuiltinToolCatalog(context).map((item) => [item.name, item]))
	return definitions.flatMap((definition) => {
		if (definition.type !== "function") return []
		const name = definition.function.name
		if (name.startsWith("mcp__") || DISCOVERY_TOOL_NAME_SET.has(name)) {
			throw new Error(`Reserved builtin tool name: ${name}`)
		}
		const catalog = catalogByName.get(name)
		if (!catalog) throw new Error(`Builtin tool catalog is missing ${name}`)
		return [
			{
				name,
				definition,
				catalog: { ...catalog, descriptionSource: "clara" },
				parentId: `core:${categorySlug(catalog.category)}`,
				execute: async (args: Record<string, unknown>, signal?: AbortSignal, invocationId?: string) => {
					assertToolAllowed(scope, name)
					const result = await callBuiltinTool(name, args, {
						...context,
						signal: signal ?? context?.signal,
						invocationId,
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

function capabilityGroups(
	bindings: Map<string, ResolvedToolBinding>,
	builtinParentIds: Set<string>,
	mcpServers: MCPServerConfig[],
	mcpLease: MCPPoolLease,
): CapabilityGroup[] {
	const core = [...builtinParentIds]
		.map((id): CapabilityGroup => {
			const category =
				[...bindings.values()].find((binding) => binding.parentId === id)?.catalog.category ?? id.slice(5)
			const slug = categorySlug(category)
			return {
				id,
				title: category,
				description:
					maybeLlmString(`capabilities.core.${slug}.description`) ??
					llmString("capabilities.core.default_description", { category }),
				source: "core",
				status: "available",
			}
		})
		.sort((a, b) => a.title.localeCompare(b.title))

	const mcp = mcpServers.map((server): CapabilityGroup => {
		const state = stateFor(mcpLease, server.name)
		const title = trimmedOrUndefined(server.title) ?? humanize(server.name)
		return {
			id: `mcp:${server.name}`,
			title,
			description:
				trimmedOrUndefined(server.description) ?? llmString("capabilities.mcp.default_description", { title }),
			source: "mcp",
			...publicState(state),
		}
	})
	return [...core, ...mcp]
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

function assertKnownParent(
	parent: string,
	bindings: Map<string, ResolvedToolBinding>,
	builtinParentIds: Set<string>,
	mcpServers: MCPServerConfig[],
): void {
	if (builtinParentIds.has(parent) || [...bindings.values()].some((binding) => binding.parentId === parent)) return
	if (parent.startsWith("mcp:") && mcpServers.some((server) => `mcp:${server.name}` === parent)) return
	throw new Error(llmString("tool_errors.capability.parent_unavailable", { parent }))
}

function requiredString(value: unknown, errorKey: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(llmString(errorKey))
	return value.trim()
}

function categorySlug(category: string): string {
	return (
		category
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || "other"
	)
}

function humanize(value: string): string {
	return value
		.replace(/[_-]+/g, " ")
		.replace(/\b\w/g, (character) => character.toUpperCase())
		.trim()
}

function trimmedOrUndefined(value: string | undefined): string | undefined {
	const trimmed = value?.trim()
	if (!trimmed) return undefined
	return trimmed
}
