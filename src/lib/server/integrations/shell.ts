import { runCommand } from "./shell-exec"

export interface ShellRunResult {
	stdout: string
	stderr: string
	exitCode: number | null
}

export async function runShell(
	command: string,
	cwd?: string,
	timeoutSeconds = 0,
	env?: Record<string, string>,
	signal?: AbortSignal,
): Promise<ShellRunResult> {
	const seconds = Math.max(0, Math.floor(timeoutSeconds))
	const result = await runCommand(command, {
		cwd,
		timeoutMs: seconds > 0 ? seconds * 1000 : undefined,
		env,
		signal,
	})
	if (result.cancelled)
		throw Object.assign(signal?.reason instanceof Error ? signal.reason : new Error("Shell command cancelled"), {
			result,
		})
	if (result.timedOut) throw new Error(`shell command timed out after ${seconds}s`)
	return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
}
