import type OpenAI from "openai"
import type { MCPServerConfig } from "$lib/types/settings"
import type { ToolCatalogItem } from "$lib/types/tools"
import { callMCPResult, getResolvedMcpTools, type MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import { llmString } from "../llm/strings"
import {
	callBuiltinTool,
	callTool,
	getBuiltinToolCatalog,
	getBuiltinToolDefinitions,
	type ToolContext,
	type ToolResult,
} from "../tools/registry"
import { assertToolAllowed, type ToolPermissionScope } from "../tools/permissions"
import { splitExecutionArguments, normalizedExecutionArguments, executionResources } from "../tools/execution-policy"
import { reuseAcceptedToolJob } from "./tool-checkpoints"
import { currentUserId } from "../core/users"
import type { JobOwner } from "../tools/jobs/store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { workflowNames } from "../tools/workflows/spec"
import { toolPolicy } from "./tool-policy"
import { toolContextData, toolRegistry } from "../tools/native-registry"
import { acknowledgeTool } from "../tools/registry"
import { toolJobRunId } from "../tools/jobs/service"
import { defaultWorkspace } from "../core/workspace"

const DISCOVERY_CONNECTION_TIMEOUT_MS = 1_000
interface ToolGroup {
	id: string
	description: string
}
interface ResolvedToolBinding {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	catalog: ToolCatalogItem
	mcp?: { serverName: string; rawToolName: string }
}

export interface ToolExposure {
	visibleTools: () => OpenAI.Chat.ChatCompletionTool[]
	discoveryToolNames?: () => string[]
	availableDefinitions?: () => OpenAI.Chat.ChatCompletionTool[]
	permissionScope?: ToolPermissionScope
	/** Record model-authored native calls only; harness executions do not retain schemas. */
	completeStep?: (calledTools: readonly string[]) => void
	execute: (name: string, args: Record<string, unknown>) => Promise<string | ToolResult>
	isDiscoveryTool: (name: string) => boolean
	acknowledge?: (name: string, callId: string, owner: Omit<JobOwner, "userId" | "profile">) => Promise<void>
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
	const directRunId = input.toolContext?.invocation?.owner.runId ?? toolJobRunId()
	const discoveryNames = new Set(["tools_list"])
	const bindings = new Map<string, ResolvedToolBinding>()
	const songyaTypes = new Map<string, { instructions: string; write_schemas: Record<string, unknown> }>()
	let discovered: string[] = []
	let used: string[] = []
	const syncBindings = (refreshMcp = true): void => {
		for (const [name, binding] of bindings)
			if (refreshMcp || binding.catalog.source === "builtin") bindings.delete(name)
		for (const binding of builtinBindings(
			{
				...input.toolContext,
				profile: input.permissionScope?.profile ?? input.toolContext?.profile,
				signal: input.signal ?? input.toolContext?.signal,
				modelFacing: true,
			},
			discoveryNames,
		))
			addBinding(bindings, binding)
		if (refreshMcp)
			for (const binding of mcpBindings(
				input.mcpLease.handles(),
				songyaTypes.get(currentUserId())?.write_schemas,
			))
				addBinding(bindings, binding)
	}

	syncBindings()

	const policy = <T>(command: string, fields: Record<string, unknown> = {}): T => {
		const listing = command === "discover" && !fields.prepare
		return toolPolicy<T>(command, input.permissionScope, {
			bindings: [...bindings.values()].map(({ name, catalog }) => ({
				name,
				catalog: listing
					? catalog
					: { category: catalog.category, source: catalog.source, serverName: catalog.serverName },
			})),
			servers: input.mcpServers.map(({ name, group, title, description }) => ({
				name,
				group,
				title,
				description,
			})),
			handles: input.mcpLease.handles().map(({ name, instructions }) => ({
				name,
				instructions: listing
					? [instructions, name === "songya" ? songyaTypes.get(currentUserId())?.instructions : undefined]
							.filter(Boolean)
							.join("\n")
					: undefined,
			})),
			discovered,
			used,
			sessionId: input.toolContext?.sessionId ?? input.permissionScope?.sessionId,
			...fields,
		})
	}

	const permittedExecution = (name: string) =>
		discoveryNames.has(name) ||
		toolPolicy<boolean>("authorize", input.permissionScope, {
			name,
			exposure: true,
			sessionId: input.toolContext?.sessionId ?? input.permissionScope?.sessionId,
		})
	const exposure: ToolExposure = {
		permissionScope: input.permissionScope,
		availableDefinitions: () => {
			syncBindings()
			return policy<string[]>("catalog").map((name) => bindings.get(name)!.definition)
		},
		completeStep: (calledTools) => {
			const next = policy<{ used: string[]; discovered: string[] }>("complete", { called: calledTools })
			used = next.used
			discovered = next.discovered
		},
		discoveryToolNames: () => [...discoveryNames],
		visibleTools: () => {
			syncBindings()
			const projection = policy<{ groups: ToolGroup[]; names: string[] }>("visible")
			return [
				...toolRegistry<OpenAI.Chat.ChatCompletionTool[]>("discovery-definitions", {
					groups: projection.groups,
				}),
				...projection.names.map((name) => bindings.get(name)!.definition),
			]
		},
		isDiscoveryTool: (name) => discoveryNames.has(name),
		acknowledge: async (name, callId, owner) => {
			if (input.toolContext?.publications) return
			if (!toolRegistry<boolean>("immediate", { name })) return
			await acknowledgeTool({
				name,
				callId,
				owner: {
					...owner,
					userId: currentUserId(),
					profile: input.permissionScope?.profile,
					parentJobId: input.toolContext?.parentJobId ?? owner.parentJobId,
					playbookRunId: input.toolContext?.playbookRunId,
				},
			})
		},
		dispatch: async (name, inputArgs, callId, owner) => {
			const eligible = permittedExecution(name)
			const { recoveryJobIds, maxContextBytes, ...jobOwner } = owner
			const { args, options } = splitExecutionArguments(inputArgs)
			if (discoveryNames.has(name)) {
				if (options.depends_on?.length) throw new Error("Discovery tools require an immediate wait result")
				return exposure.execute(name, args)
			}
			syncBindings()
			if (!bindings.has(name) && name.startsWith("mcp__")) {
				for (const server of input.mcpServers) {
					if (!name.startsWith(`mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`)) continue
					await input.mcpLease.ensureConnected(server.name, { wait: true, signal: input.signal })
					syncBindings()
				}
			}
			const binding = bindings.get(name)
			if (!eligible || !binding) throw new Error(`Unknown or unavailable tool ${name}`)
			const normalized = normalizedExecutionArguments(binding.definition, args)
			if (toolRegistry<boolean>("immediate", { name })) {
				if (options.depends_on?.length)
					throw new Error("This tool requires an immediate result without dependencies")
				const result = await callBuiltinTool(name, normalized, {
					...input.toolContext,
					permissionScope: input.permissionScope,
					profile: input.permissionScope?.profile ?? input.toolContext?.profile,
					sessionId: owner.sessionId,
					signal: input.signal,
					maxResultBytes: maxContextBytes,
					modelFacing: true,
					pathsPrepared: true,
					invocation: {
						callId,
						owner: {
							...jobOwner,
							userId: currentUserId(),
							profile: input.permissionScope?.profile,
							parentJobId: input.toolContext?.parentJobId ?? owner.parentJobId,
							playbookRunId: input.toolContext?.playbookRunId,
						},
					},
				})
				if (result === null) throw new Error(`Immediate tool ${name} is unavailable`)
				return result
			}
			const { dispatchToolJob, waitForToolJob } = await import("../tools/jobs/service")
			const accepted = recoveryJobIds?.length
				? reuseAcceptedToolJob(
						getToolJobStore(),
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
					playbookRunId: input.toolContext?.playbookRunId,
					parentIteration: input.toolContext?.parentIteration ?? owner.parentIteration,
				},
				resources: executionResources(name, userId),
				dependencies: options.depends_on ?? [],
				signal: input.signal,
				toolContext:
					!workflowNames.has(name) &&
					!["run_playbook", "propose_identity_edit", "generate_image", "edit_image"].includes(name)
						? {
								...toolContextData(input.toolContext),
								pathsPrepared: true,
								profile: input.permissionScope?.profile ?? input.toolContext?.profile,
								permissionScope: input.permissionScope,
								modelFacing: true,
								messageId: owner.messageId,
								selectedMcp: binding.mcp && {
									...binding.mcp,
									handle: input.mcpLease
										.handles()
										.find((handle) => handle.name === binding.mcp!.serverName),
									definition: binding.definition,
								},
							}
						: undefined,
			})
		},
		execute: async (name, args) => {
			// Keep the selected MCP binding through a failed invocation for completion/retention.
			syncBindings(discoveryNames.has(name))
			const eligible = permittedExecution(name)
			if (name === "tools_list") {
				const prepared = policy<{
					servers?: Pick<MCPServerConfig, "name" | "group" | "title" | "description">[]
					status?: string
					group?: string
				}>("discover", {
					args,
					prepare: true,
				})
				if (prepared.status) return JSON.stringify(prepared)
				const servers = prepared.servers!
				const group = prepared.group!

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
				const songya = input.mcpLease
					.handles()
					.find((handle) => handle.name === "songya" && servers.some((server) => server.name === "songya"))
				if (songya) {
					const user = currentUserId()
					try {
						const result = await callMCPResult(
							songya,
							"type_configuration",
							{ user, schemas: true },
							input.signal,
						)
						if (result.isError) throw new Error(result.text)
						const envelope = result.structuredContent as
							| { data?: { user: string; instructions: string; write_schemas: Record<string, unknown> } }
							| undefined
						if (
							envelope?.data?.user !== user ||
							typeof envelope.data.instructions !== "string" ||
							!envelope.data.write_schemas
						)
							throw new Error("Songya did not return type settings for the selected user")
						songyaTypes.set(user, envelope.data)
					} catch (error) {
						input.signal?.throwIfAborted()
						songyaTypes.set(user, {
							instructions:
								"Type settings could not be read. Omit type, keep other users' classifications unchanged, and report this issue: " +
								(error instanceof Error ? error.message : String(error)),
							write_schemas: {},
						})
					}
				}
				syncBindings()
				const response = policy<{ tools: ToolCatalogItem[] }>("discover", {
					group,
					selected: servers,
					states: input.mcpLease.states(),
					rejected: servers
						.filter((_, index) => connections[index].status === "rejected")
						.map((server) => server.name),
				})
				discovered = response.tools.map((tool) => tool.name)
				return JSON.stringify(response)
			}

			let binding = eligible ? bindings.get(name) : undefined
			if (!binding && name.startsWith("mcp__")) {
				const likelyServers = input.mcpServers.filter((server) =>
					name.startsWith(`mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`),
				)
				for (const server of likelyServers) {
					await input.mcpLease.ensureConnected(server.name, { wait: true, signal: input.signal })
					syncBindings()
					binding = bindings.get(name)
					if (binding) break
				}
			}
			if (!binding) throw new Error(llmString("tool_errors.capability.unknown_tool", { tool: name }))
			if (binding.mcp && !input.mcpLease.handles().some((handle) => handle.name === binding.mcp!.serverName))
				await input.mcpLease.ensureConnected(binding.mcp.serverName, { wait: true, signal: input.signal })
			assertToolAllowed(input.permissionScope, name)
			return callTool(
				name,
				args,
				{
					...input.toolContext,
					permissionScope: input.permissionScope,
					profile: input.permissionScope?.profile ?? input.toolContext?.profile,
					sessionId: input.permissionScope?.sessionId ?? input.toolContext?.sessionId,
					signal: input.signal,
					modelFacing: true,
					invocation: {
						callId: toolJobRunId(),
						owner: {
							userId: currentUserId(),
							runId: directRunId,
							profile: input.permissionScope?.profile,
							sessionId: input.permissionScope?.sessionId ?? input.toolContext?.sessionId,
							workspace: input.toolContext?.invocation?.owner.workspace ?? defaultWorkspace(),
						},
					},
				},
				input.mcpLease.handles(),
			)
		},
	}
	return exposure
}

function builtinBindings(context: ToolContext | undefined, discoveryNames: ReadonlySet<string>): ResolvedToolBinding[] {
	const definitions = getBuiltinToolDefinitions(context)
	const catalogByName = new Map(getBuiltinToolCatalog(context, definitions).map((item) => [item.name, item]))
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
			},
		]
	})
}

function mcpBindings(handles: MCPClientHandle[], songyaSchemas?: Record<string, unknown>): ResolvedToolBinding[] {
	return getResolvedMcpTools(handles, songyaSchemas).map((tool) => ({
		name: tool.name,
		definition: tool.definition,
		catalog: tool.catalog,
		mcp: { serverName: tool.handle.name, rawToolName: tool.rawToolName },
	}))
}

function addBinding(bindings: Map<string, ResolvedToolBinding>, binding: ResolvedToolBinding): void {
	if (bindings.has(binding.name)) throw new Error(`Duplicate model tool name: ${binding.name}`)
	bindings.set(binding.name, binding)
}
