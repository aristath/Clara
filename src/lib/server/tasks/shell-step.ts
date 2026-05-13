import { currentUserId } from "../core/users"
import { expandPath } from "../core/workspace"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import { runShell } from "../integrations/shell"
import { llmString } from "../llm/strings"
import { HR } from "./execution-format"
import type { ExecutionStep } from "./execution-types"
import { substitute } from "./substitute"

type ShellStep = Extract<ExecutionStep, { type: "shell" }>

export interface PreparedShellStep {
	command: string
	cwd?: string
	timeout: number
}

export interface ShellStepResult {
	output: string
	exitCode: number | null
}

export function prepareShellStep(
	step: ShellStep,
	outputs: Map<string, string>,
	itemStack: string[],
	workspace: string,
): PreparedShellStep {
	const command = substitute(expandPath(step.config.command, workspace), outputs, itemStack)
	const cwd = step.config.cwd ? substitute(expandPath(step.config.cwd, workspace), outputs, itemStack) : undefined
	return {
		command,
		cwd,
		timeout: step.config.timeout ?? 0,
	}
}

export async function runPreparedShellStep(step: PreparedShellStep): Promise<ShellStepResult> {
	const { stdout, stderr, exitCode } = await runShell(step.command, step.cwd, step.timeout, {
		CLARA_USER_ID: currentUserId(),
		CLARA_DATA_DIR: CLARA_DIR,
		CLARA_APP_ROOT: appRoot(),
	})
	const output = formatShellOutput(stdout, stderr, exitCode)
	return { output, exitCode }
}

export function assertShellStepSucceeded(result: ShellStepResult): void {
	const { exitCode } = result
	if (exitCode !== null && exitCode !== 0) {
		throw new Error(`Shell command exited with code ${exitCode}`)
	}
}

export function shellCommandLog(step: PreparedShellStep): string {
	return step.command + (step.cwd ? `\n(cwd: ${step.cwd})` : "")
}

export function shellStartText(step: PreparedShellStep): string {
	return `${HR}\n[SHELL]\n$ ${step.command}\n${step.cwd ? `(cwd: ${step.cwd})\n` : ""}${HR}\n`
}

export function shellResultText(output: string): string {
	return `${output}\n${HR}\n`
}

function formatShellOutput(stdout: string, stderr: string, exitCode: number | null): string {
	const parts: string[] = []
	if (stdout.trim()) parts.push(stdout.trim())
	if (stderr.trim()) parts.push(`${llmString("tool_results.stderr_header")}\n${stderr.trim()}`)
	if (exitCode !== null && exitCode !== 0) parts.push(llmString("tool_results.exit_header", { exit_code: exitCode }))
	return parts.join("\n") || llmString("tool_results.empty")
}
