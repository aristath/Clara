import { exec } from "node:child_process"
import { promisify } from "node:util"
import { errorMessage } from "@clara/shared"

const execAsync = promisify(exec)

export interface ShellExecResult {
	stdout: string
	stderr: string
	exitCode: number | null
	timedOut: boolean
	signal: string | null
}

interface ExecFailure {
	code?: unknown
	killed?: unknown
	message?: unknown
	signal?: unknown
	stderr?: unknown
	stdout?: unknown
}

export async function runCommand(
	command: string,
	opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
): Promise<ShellExecResult> {
	try {
		const { stdout, stderr } = await execAsync(command, {
			// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- empty cwd must fall through to undefined (process default); `??` would pass "" as the working dir
			cwd: opts.cwd || undefined,
			timeout: opts.timeoutMs,
			maxBuffer: 8 * 1024 * 1024,
			env: opts.env ? { ...process.env, ...opts.env } : undefined,
		})
		return { stdout, stderr, exitCode: 0, timedOut: false, signal: null }
	} catch (err: unknown) {
		const failure = execFailure(err)
		const signal = typeof failure.signal === "string" ? failure.signal : null
		const stdout = outputText(failure.stdout)
		const stderr = outputText(failure.stderr) || errorMessage(err)
		return {
			stdout,
			stderr,
			exitCode: typeof failure.code === "number" ? failure.code : null,
			timedOut: failure.killed === true && signal === "SIGTERM",
			signal,
		}
	}
}

function execFailure(error: unknown): ExecFailure {
	return error && typeof error === "object" ? error : { message: errorMessage(error) }
}

function outputText(value: unknown): string {
	if (typeof value === "string") return value
	if (Buffer.isBuffer(value)) return value.toString()
	if (value && typeof value === "object" && "toString" in value && typeof value.toString === "function") {
		return (value as { toString(): string }).toString()
	}
	return ""
}
