import { currentUserId } from "../core/users"
import { expandPath } from "../core/workspace"
import { appRoot } from "../core/app-root"
import { ASSISTANT_DIR } from "../core/paths"
import { runShell } from "../integrations/shell"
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
		ASSISTANT_USER_ID: currentUserId(),
		ASSISTANT_DATA_DIR: ASSISTANT_DIR,
		ASSISTANT_APP_ROOT: appRoot(),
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
	if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`)
	if (exitCode !== null && exitCode !== 0) parts.push(`[exit ${exitCode}]`)
	return parts.join("\n") || "(no output)"
}
