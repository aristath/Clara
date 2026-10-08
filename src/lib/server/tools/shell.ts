import { runCommand } from "../integrations/shell-exec"
import { currentUserId } from "../core/users"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import { llmString } from "../llm/strings"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export async function runExec(
	command: string,
	opts: { cwd?: string; timeout?: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string; exitCode: number | null; cancelled?: boolean }> {
	const result = await runCommand(command, {
		cwd: opts.cwd,
		timeoutMs: opts.timeout,
		signal: opts.signal,
		env: {
			CLARA_USER_ID: currentUserId(),
			CLARA_DATA_DIR: CLARA_DIR,
			CLARA_APP_ROOT: appRoot(),
		},
	})
	return {
		stdout: result.stdout,
		stderr: result.stderr,
		exitCode: result.exitCode,
		...(result.cancelled ? { cancelled: true } : {}),
	}
}

export function formatExecResult(stdout: string, stderr: string, exitCode: number | null): string {
	const parts: string[] = []
	if (stdout.trim()) parts.push(stdout.trim())
	if (stderr.trim()) parts.push(`${llmString("tool_results.stderr_header")}\n${stderr.trim()}`)
	if (exitCode !== null && exitCode !== 0) parts.push(llmString("tool_results.exit_header", { exit_code: exitCode }))
	return parts.join("\n") || llmString("tool_results.empty")
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

function shellToolTimeoutMs(value: unknown): number | undefined {
	const raw = optionalFiniteNumberArg(value, "timeout")
	const seconds = raw !== undefined ? Math.max(0, Math.min(3600, Math.floor(raw))) : 30
	return seconds > 0 ? seconds * 1000 : undefined
}

export const shellTools: BuiltinTool[] = [
	{
		name: "run_shell",
		definition: {
			type: "function",
			function: {
				name: "run_shell",
				description: "",
				parameters: {
					type: "object",
					properties: {
						command: { type: "string", description: "" },
						cwd: { type: "string", description: "" },
						timeout: { type: "number", description: "" },
					},
					required: ["command"],
				},
			},
		},
		execute: async ({ command, cwd, timeout }, ctx) => {
			const { stdout, stderr, exitCode, cancelled } = await runExec(requiredStringArg(command, "command"), {
				cwd: optionalStringArg(cwd, "cwd"),
				timeout: shellToolTimeoutMs(timeout),
				signal: ctx?.signal,
			})
			return {
				ok: exitCode === 0,
				text: formatExecResult(stdout, stderr, exitCode),
				data: { stdout, stderr, exitCode, ...(cancelled ? { cancelled: true } : {}) },
			}
		},
	},
]
