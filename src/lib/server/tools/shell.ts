import { runCommand } from "../integrations/shell-exec"
import { currentUserId } from "../core/users"
import { appRoot } from "../core/app-root"
import { ASSISTANT_DIR } from "../core/paths"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export async function runExec(command: string, opts: { cwd?: string; timeout?: number }): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
	const result = await runCommand(command, {
		cwd: opts.cwd,
		timeoutMs: opts.timeout,
		env: {
			ASSISTANT_USER_ID: currentUserId(),
			ASSISTANT_DATA_DIR: ASSISTANT_DIR,
			ASSISTANT_APP_ROOT: appRoot(),
		},
	})
	return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode }
}

export function formatExecResult(stdout: string, stderr: string, exitCode: number | null): string {
	const parts: string[] = []
	if (stdout.trim()) parts.push(stdout.trim())
	if (stderr.trim()) parts.push(`[stderr]\n${stderr.trim()}`)
	if (exitCode !== null && exitCode !== 0) parts.push(`[exit ${exitCode}]`)
	return parts.join("\n") || "(no output)"
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

function shellToolTimeoutMs(value: unknown): number | undefined {
	const raw = optionalFiniteNumberArg(value, "timeout")
	const seconds = raw !== undefined
		? Math.max(0, Math.min(3600, Math.floor(raw)))
		: 30
	return seconds > 0 ? seconds * 1000 : undefined
}

export const shellTools: BuiltinTool[] = [
	{
		name: "run_shell",
		definition: {
			type: "function",
			function: {
				name: "run_shell",
				description: "Run a shell command and return its stdout and stderr. The command and cwd may use @/ (workspace) and ~/ (home) prefixes - they are expanded before execution.",
				parameters: {
					type: "object",
					properties: {
						command: { type: "string", description: "Shell command to execute. Supports @/ (workspace) and ~/ (home) prefixes." },
						cwd:     { type: "string", description: "Working directory (optional). Supports @/ and ~/ prefixes." },
						timeout: { type: "number", description: "Timeout in seconds (default 30)." },
					},
					required: ["command"],
				},
			},
		},
		execute: async ({ command, cwd, timeout }) => {
			const { stdout, stderr, exitCode } = await runExec(requiredStringArg(command, "command"), {
				cwd: optionalStringArg(cwd, "cwd"),
				timeout: shellToolTimeoutMs(timeout),
			})
			return {
				ok: exitCode === 0,
				text: formatExecResult(stdout, stderr, exitCode),
				data: { stdout, stderr, exitCode },
			}
		},
	},
]
