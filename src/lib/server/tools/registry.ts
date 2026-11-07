import type OpenAI from "openai"
import type { ToolCatalogItem } from "$lib/types/tools"
import type { MCPClientHandle } from "../integrations/mcp"
import { homedir } from "node:os"
import { isInnerProfile } from "@clara/shared"
import { loadSettings } from "../core/settings"
import { assertToolAllowed } from "./permissions"
import { toolContextData, toolRegistry } from "./native-registry"
import { invokeNativeTool, acknowledgeNativeTool } from "./jobs/service"
import type { ToolContext, ToolPublication, ToolResult } from "./types"

export type { AgentRunOpts, ToolContext, ToolPublication, ToolResult } from "./types"

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	return toolRegistry("definitions", { context: toolContextData(ctx) })
}

export function getBuiltinToolCatalog(
	ctx?: ToolContext,
	definitions = getBuiltinToolDefinitions(ctx),
): ToolCatalogItem[] {
	return toolRegistry("catalog", { definitions })
}

export async function callBuiltinTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext,
): Promise<string | ToolResult | null> {
	await authorize(name, ctx)
	if (!toolRegistry<boolean>("registered", { name })) return null
	return callNativeTool(name, args, ctx)
}

/** M4 aliases resolve before admission, so an unknown builtin cannot retain a null
 * receipt under the identity belonging to its canonical MCP invocation. */
export async function callTool(
	name: string,
	args: Record<string, unknown>,
	ctx: ToolContext,
	handles: MCPClientHandle[],
): Promise<string | ToolResult> {
	await authorize(name, ctx)
	if (toolRegistry<boolean>("registered", { name })) return (await callNativeTool(name, args, ctx))!
	const selected = toolRegistry<{ name: string; selectedMcp: Record<string, unknown> }>("mcp-resolve", {
		name,
		handles,
	})
	await authorize(selected.name, ctx)
	return (await callNativeTool(selected.name, args, ctx, selected.selectedMcp))!
}

async function authorize(name: string, ctx?: ToolContext) {
	if (ctx?.permissionScope) assertToolAllowed(ctx.permissionScope, name)
	if (ctx?.profile && isInnerProfile(ctx.profile))
		assertToolAllowed({ profile: ctx.profile, sessionId: ctx.sessionId, settings: await loadSettings() }, name)
}

async function callNativeTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext,
	selectedMcp?: Record<string, unknown>,
): Promise<string | ToolResult | null> {
	if (!ctx?.invocation) throw new Error("Tool invocation identity is required")
	const { callId, owner } = ctx.invocation
	const publication = { name, callId, owner }
	const context: Record<string, unknown> = {
		...toolContextData(ctx),
		profile: ctx.profile ?? owner.profile,
		sessionId: ctx.sessionId ?? owner.sessionId,
		messageId: ctx.messageId ?? owner.messageId,
		parentJobId: ctx.parentJobId ?? owner.parentJobId,
		parentIteration: ctx.parentIteration ?? owner.parentIteration,
		playbookRunId: ctx.playbookRunId ?? owner.playbookRunId,
		pathsPrepared: ctx.pathsPrepared ?? true,
		workspace: owner.workspace,
		executionCwd: process.cwd(),
		home: homedir(),
		selectedMcp,
	}
	if (name === "scratchpad_json_write") {
		// Keep JS value semantics on the original calling stack. Only the
		// resulting text crosses; no function or class instance enters a job.
		toolRegistry("json-input", { args: { path: args.path } })
		context.json = JSON.stringify(args.value) ?? "undefined"
		args = { ...args, value: undefined }
	}
	ctx.publications?.push(publication)
	return invokeNativeTool({
		name,
		args,
		callId,
		owner,
		resources: [], // The native invocation owner derives admission resources.
		dependencies: [],
		signal: ctx.signal,
		toolContext: context,
	})
}

export async function acknowledgeTool(publication: ToolPublication): Promise<void> {
	await acknowledgeNativeTool(publication)
}
