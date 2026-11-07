import { currentUserId } from "../core/users"
import { expandBasePath, expandPlaybookCwdPath } from "../core/workspace"
import { ensurePlaybookWorkspace } from "./durable-run-state"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import { persistConversationState } from "../chat/state-engine"
import { toolRegistry } from "../tools/native-registry"
import { runShell } from "../integrations/shell"
import { HR } from "./execution-format"
import type { ExecutionStep } from "./execution-types"
import { substitute } from "./substitute"

type ShellStep = Extract<ExecutionStep, { type: "shell" }>

export interface PreparedShellStep {
	command: string
	cwd?: string
	timeout: number
	playbookCwd: string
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
	playbookId: string,
	playbookCwd: string,
	playbookCwdResolver: (playbookId: string) => string,
): PreparedShellStep {
	const context = { workspace, playbookId, playbookCwd, playbookCwdResolver }
	const command = expandPlaybookCwdPath(substitute(expandBasePath(step.config.command), outputs, itemStack), context)
	const rawCwd = step.config.cwd ?? "PLAYBOOK_CWD"
	const cwd = expandPlaybookCwdPath(substitute(expandBasePath(rawCwd), outputs, itemStack), context)
	return {
		command,
		cwd,
		timeout: step.config.timeout ?? 0,
		playbookCwd,
	}
}

export async function runPreparedShellStep(
	step: PreparedShellStep,
	signal?: AbortSignal,
	authorize?: () => void,
): Promise<ShellStepResult> {
	await ensurePlaybookWorkspace(step.playbookCwd)
	authorize?.()
	const { stdout, stderr, exitCode } = await runShell(
		step.command,
		step.cwd,
		step.timeout,
		{
			CLARA_USER_ID: currentUserId(),
			CLARA_DATA_DIR: CLARA_DIR,
			CLARA_APP_ROOT: appRoot(),
		},
		signal,
	)
	const output = await persistConversationState<string>(() =>
		toolRegistry("shell-output", { stdout, stderr, exitCode }),
	)
	return { output, exitCode }
}

export function assertShellStepSucceeded(result: ShellStepResult): void {
	const { exitCode } = result
	if (exitCode !== 0) {
		throw new Error(
			exitCode === null
				? "Shell command ended without an exit code"
				: `Shell command exited with code ${exitCode}`,
		)
	}
}

export function shellStartText(step: PreparedShellStep): string {
	return `${HR}\n[SHELL]\n$ ${step.command}\n${step.cwd ? `(cwd: ${step.cwd})\n` : ""}${HR}\n`
}

export function shellResultText(output: string): string {
	return `${output}\n${HR}\n`
}
