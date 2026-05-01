import { exec } from "node:child_process"
import { promisify } from "node:util"

const execAsync = promisify(exec)

export interface ShellRunResult {
	stdout: string
	stderr: string
	exitCode: number | null
}

export async function runShell(command: string, cwd?: string, timeoutSeconds = 30): Promise<ShellRunResult> {
	try {
		const { stdout, stderr } = await execAsync(command, {
			cwd: cwd || undefined,
			timeout: timeoutSeconds * 1000,
			maxBuffer: 8 * 1024 * 1024,
		})
		return { stdout, stderr, exitCode: 0 }
	} catch (err: any) {
		if (err?.killed && err?.signal === "SIGTERM") {
			throw new Error(`shell command timed out after ${timeoutSeconds}s`)
		}
		const stdout = typeof err?.stdout === "string" ? err.stdout : (err?.stdout?.toString?.() ?? "")
		const stderr = typeof err?.stderr === "string" ? err.stderr : (err?.stderr?.toString?.() ?? err?.message ?? "")
		return { stdout, stderr, exitCode: typeof err?.code === "number" ? err.code : null }
	}
}
