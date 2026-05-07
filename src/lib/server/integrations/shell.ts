import { runCommand } from "./shell-exec"

export interface ShellRunResult {
	stdout: string
	stderr: string
	exitCode: number | null
}

export async function runShell(command: string, cwd?: string, timeoutSeconds = 30): Promise<ShellRunResult> {
	const result = await runCommand(command, { cwd, timeoutMs: timeoutSeconds * 1000 })
	if (result.timedOut) throw new Error(`shell command timed out after ${timeoutSeconds}s`)
	return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
}
