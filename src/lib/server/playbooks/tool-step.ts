import { toolResultToText } from "../tools/types"
import type { MCPClientHandle } from "../integrations/mcp"
import { callMCPTool, getResolvedMcpTools } from "../integrations/mcp"
import { valueUsesPlaybookCwd } from "../core/workspace"
import { ensurePlaybookWorkspace } from "./durable-run-state"
import { expandToolArguments } from "../tools/argument-paths"
import { callBuiltinTool, type ToolContext } from "../tools/registry"
import { assertToolAllowed, type ToolPermissionScope } from "../tools/permissions"
import { interpretationCall } from "./interpretation-engine.ts"
import { HR } from "./execution-format"
import type { ExecutionStep } from "./execution-types"

type ToolStep = Extract<ExecutionStep, { type: "tool" }>
export interface PreparedToolStep {
	toolName: string
	args: Record<string, unknown>
	playbookCwd: string
	usesPlaybookCwd?: boolean
}

export function prepareToolStep(
	step: ToolStep,
	outputs: Map<string, string>,
	itemStack: string[],
	workspace: string,
	playbookId: string,
	playbookCwd: string,
	playbookCwdResolver: (playbookId: string) => string,
): PreparedToolStep {
	const { toolName, args: substitutedArgs } = interpretationCall<{ toolName: string; args: Record<string, unknown> }>(
		"tool-input",
		[step, [...outputs], itemStack],
	)
	return {
		toolName,
		args: expandToolArguments(toolName, substitutedArgs, {
			workspace,
			playbookId,
			playbookCwd,
			playbookCwdResolver,
		}),
		playbookCwd,
		usesPlaybookCwd: valueUsesPlaybookCwd(substitutedArgs),
	}
}

export async function runPreparedToolStep(
	step: PreparedToolStep,
	mcpHandles: MCPClientHandle[],
	toolContext: ToolContext,
	toolPermissionScope?: ToolPermissionScope,
): Promise<string> {
	assertToolAllowed(toolPermissionScope, step.toolName)
	if (step.usesPlaybookCwd) {
		await ensurePlaybookWorkspace(step.playbookCwd)
		assertToolAllowed(toolPermissionScope, step.toolName)
	}
	const builtinResult = await callBuiltinTool(step.toolName, step.args, toolContext)
	if (builtinResult !== null) return toolResultToText(builtinResult)

	const tools = getResolvedMcpTools(mcpHandles)
	const matches = tools.filter((tool) => tool.name === step.toolName || tool.rawToolName === step.toolName)
	if (matches.length !== 1)
		throw new Error(`Tool "${step.toolName}" ${matches.length ? "is ambiguous" : "not found"}`)
	assertToolAllowed(toolPermissionScope, matches[0].name)
	return toolResultToText(
		await callMCPTool(mcpHandles, matches[0].name, step.args, toolContext.signal, toolContext.invocationId),
	)
}

export function toolStartText(step: PreparedToolStep): string {
	return `${HR}\n[TOOL CALL] ${step.toolName}\n${JSON.stringify(step.args, null, 2)}\n`
}

export function toolResultText(step: PreparedToolStep, result: string): string {
	return `${HR}\n[TOOL RESULT] ${step.toolName}\n${result}\n`
}
