import { exec } from "node:child_process"
import { promisify } from "node:util"

const execAsync = promisify(exec)

export interface ShellRunResult {
	stdout: string
	stderr: string
}

export async function runShell(command: string, cwd?: string, timeoutSeconds = 30): Promise<ShellRunResult> {
	const { stdout, stderr } = await execAsync(command, {
		cwd: cwd || undefined,
		timeout: timeoutSeconds * 1000,
		maxBuffer: 8 * 1024 * 1024,
	})
	return { stdout, stderr }
}
