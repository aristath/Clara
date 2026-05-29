import type { MCPClientHandle } from "../integrations/mcp"
import { callMCPTool } from "../integrations/mcp"
import { ensureTaskWorkspace, expandPaths, valueUsesTaskCwd } from "../core/workspace"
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
	taskCwd: string
	usesTaskCwd?: boolean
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
	taskId: string,
	taskCwd: string,
	taskCwdResolver: (taskId: string) => string,
): PreparedToolStep {
	const toolName = substitute(step.config.tool, outputs, itemStack).trim()
	if (!toolName) throw new Error(`Task step "${step.id}" must specify a tool`)
	const substitutedArgs = substituteArgValue(step.config.args ?? {}, outputs, itemStack)
	if (!isRecord(substitutedArgs)) throw new Error(`Task step "${step.id}" tool args must be an object`)
	return {
		toolName,
		args: expandPaths(substitutedArgs, { workspace, taskId, taskCwd, taskCwdResolver }) as Record<string, unknown>,
		taskCwd,
		usesTaskCwd: valueUsesTaskCwd(substitutedArgs),
	}
}

export async function runPreparedToolStep(
	step: PreparedToolStep,
	mcpHandles: MCPClientHandle[],
	toolContext: ToolContext,
	toolPermissionScope?: ToolPermissionScope,
): Promise<string> {
	assertToolAllowed(toolPermissionScope, step.toolName)
	if (step.usesTaskCwd) await ensureTaskWorkspace(step.taskCwd)
	const builtinResult = await callBuiltinTool(step.toolName, step.args, toolContext)
	if (builtinResult !== null) return builtinResult

	const hasMcpTool = mcpHandles.some((handle) => handle.tools.some((tool) => tool.name === step.toolName))
	if (!hasMcpTool) throw new Error(`Tool "${step.toolName}" not found`)
	return callMCPTool(mcpHandles, step.toolName, step.args)
}

export function toolStartText(step: PreparedToolStep): string {
	return `${HR}\n[TOOL CALL] ${step.toolName}\n${JSON.stringify(step.args, null, 2)}\n`
}

export function toolResultText(step: PreparedToolStep, result: string): string {
	return `${HR}\n[TOOL RESULT] ${step.toolName}\n${result}\n`
}
