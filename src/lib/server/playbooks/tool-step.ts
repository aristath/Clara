import { toolResultToText } from "../tools/types"
import type { MCPClientHandle } from "../integrations/mcp"
import { callMCPTool, getResolvedMcpTools } from "../integrations/mcp"
import { ensurePlaybookWorkspace, valueUsesPlaybookCwd } from "../core/workspace"
import { expandToolArguments } from "../tools/argument-paths"
import { callBuiltinTool, type ToolContext } from "../tools/registry"
import { assertToolAllowed, type ToolPermissionScope } from "../tools/permissions"
import { substitute } from "./substitute"
import { HR } from "./execution-format"
import type { ExecutionStep } from "./execution-types"

type ToolStep = Extract<ExecutionStep, { type: "tool" }>
const EXACT_JSON_TEMPLATE_RE = /^\{\{[^}]+\.json\??\}\}$/

export interface PreparedToolStep {
	toolName: string
	args: Record<string, unknown>
	playbookCwd: string
	usesPlaybookCwd?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function substituteArgValue(value: unknown, outputs: Map<string, string>, itemStack: string[]): unknown {
	if (typeof value === "string") {
		const substituted = substitute(value, outputs, itemStack)
		return EXACT_JSON_TEMPLATE_RE.test(value) ? JSON.parse(substituted) : substituted
	}
	if (Array.isArray(value)) return value.map((item) => substituteArgValue(item, outputs, itemStack))
	if (isRecord(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, substituteArgValue(item, outputs, itemStack)]),
		)
	}
	return value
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
	const toolName = substitute(step.config.tool, outputs, itemStack).trim()
	if (!toolName) throw new Error(`Playbook step "${step.id}" must specify a tool`)
	const substitutedArgs = substituteArgValue(step.config.args ?? {}, outputs, itemStack)
	if (!isRecord(substitutedArgs)) throw new Error(`Playbook step "${step.id}" tool args must be an object`)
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
	if (step.usesPlaybookCwd) await ensurePlaybookWorkspace(step.playbookCwd)
	const builtinResult = await callBuiltinTool(step.toolName, step.args, toolContext)
	if (builtinResult !== null) return toolResultToText(builtinResult)

	const tools = getResolvedMcpTools(mcpHandles)
	const matches = tools.filter((tool) => tool.name === step.toolName || tool.rawToolName === step.toolName)
	if (matches.length !== 1)
		throw new Error(`Tool "${step.toolName}" ${matches.length ? "is ambiguous" : "not found"}`)
	assertToolAllowed(toolPermissionScope, matches[0].name)
	return toolResultToText(await callMCPTool(mcpHandles, matches[0].name, step.args))
}

export function toolStartText(step: PreparedToolStep): string {
	return `${HR}\n[TOOL CALL] ${step.toolName}\n${JSON.stringify(step.args, null, 2)}\n`
}

export function toolResultText(step: PreparedToolStep, result: string): string {
	return `${HR}\n[TOOL RESULT] ${step.toolName}\n${result}\n`
}
