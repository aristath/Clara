import type OpenAI from "openai"
import type { MCPServerConfig } from "$lib/types/settings"
import type { ToolCatalogItem } from "$lib/types/tools"
import { callMCPToolByRawName, callMCPResult, getResolvedMcpTools, type MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import { llmString } from "../llm/strings"
import {
	callBuiltinTool,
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
import { workflowNames } from "../tools/workflows/spec"
import { toolPolicy } from "./tool-policy"
import { WORKING_MEMORY_TOOLS } from "./working-memory"

const DISCOVERY_CONNECTION_TIMEOUT_MS = 1_000
interface ToolGroup {
	id: string
	description: string
}
interface ResolvedToolBinding {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	catalog: ToolCatalogItem
	execute(
		args: Record<string, unknown>,
		signal?: AbortSignal,
		invocationId?: string,
		messageId?: number,
	): Promise<string | ToolResult>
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
			input.permissionScope,
			discoveryNames,
		))
			addBinding(bindings, binding)
		if (refreshMcp)
			for (const binding of mcpBindings(
				input.mcpLease.handles(),
				input.mcpLease,
				input.permissionScope,
				input.signal,
			))
				addBinding(bindings, binding)
		const types = songyaTypes.get(currentUserId())
		if (types)
			for (const [name, schema] of Object.entries(types.write_schemas)) {
				const binding = bindings.get(`mcp__songya__${name}`)
				if (binding?.definition.type === "function")
					binding.definition = {
						...binding.definition,
						function: {
							...binding.definition.function,
							parameters: structuredClone(schema) as Record<string, unknown>,
						},
					}
			}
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
				...createDiscoveryDefinitions(projection.groups),
				...projection.names.map((name) => bindings.get(name)!.definition),
			]
		},
		isDiscoveryTool: (name) => discoveryNames.has(name),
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
				].includes(name)
			) {
				if (options.depends_on?.length)
					throw new Error("This tool requires an immediate result without dependencies")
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
					if (!result) throw new Error(`Immediate tool ${name} is unavailable`)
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
					playbookRunId: input.toolContext?.playbookRunId,
					parentIteration: input.toolContext?.parentIteration ?? owner.parentIteration,
				},
				resources: executionResources(name, userId),
				dependencies: options.depends_on ?? [],
				signal: input.signal,
				execute:
					!workflowNames.has(name) &&
					!["run_playbook", "propose_identity_edit", "generate_image", "edit_image"].includes(name)
						? (signal) => binding.execute(normalized, signal, `${owner.runId}:${callId}`, owner.messageId)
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
				execute: async (
					args: Record<string, unknown>,
					signal?: AbortSignal,
					invocationId?: string,
					messageId?: number,
				) => {
					assertToolAllowed(scope, name)
					const result = await callBuiltinTool(name, args, {
						...context,
						signal: signal ?? context?.signal,
						invocationId,
						messageId,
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
	return resolvedTools.map((tool) =>
		bindingForMcp(
			tool.name,
			tool.definition,
			tool.catalog,
			lease,
			tool.handle.name,
			tool.rawToolName,
			signal,
			scope,
		),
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
	scope: ToolPermissionScope | undefined,
): ResolvedToolBinding {
	return {
		name,
		definition,
		catalog,
		execute: async (args, executionSignal, invocationId) => {
			const handle =
				lease.handles().find((candidate) => candidate.name === serverName) ??
				(await lease.ensureConnected(serverName, { wait: true, signal: executionSignal ?? signal }))
			if (!handle) throw new Error(`MCP server '${serverName}' is reconnecting`)
			assertToolAllowed(scope, name)
			return callMCPToolByRawName(handle, rawToolName, args, name, executionSignal ?? signal, invocationId)
		},
	}
}

function addBinding(bindings: Map<string, ResolvedToolBinding>, binding: ResolvedToolBinding): void {
	if (bindings.has(binding.name)) throw new Error(`Duplicate model tool name: ${binding.name}`)
	bindings.set(binding.name, binding)
}
