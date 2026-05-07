import { exec } from "node:child_process"
import { promisify } from "node:util"
import type { BuiltinTool } from "./types"

const execAsync = promisify(exec)

export async function runExec(command: string, opts: { cwd?: string; timeout?: number }): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
	try {
		const { stdout, stderr } = await execAsync(command, { ...opts, maxBuffer: 8 * 1024 * 1024 })
		return { stdout, stderr, exitCode: 0 }
	} catch (err: any) {
		const stdout = typeof err?.stdout === "string" ? err.stdout : (err?.stdout?.toString?.() ?? "")
		const stderr = typeof err?.stderr === "string" ? err.stderr : (err?.stderr?.toString?.() ?? err?.message ?? "")
		return { stdout, stderr, exitCode: typeof err?.code === "number" ? err.code : null }
	}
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
			const ms = (typeof timeout === "number" ? timeout : 30) * 1000
			const { stdout, stderr, exitCode } = await runExec(String(command), {
				cwd: cwd ? String(cwd) : undefined,
				timeout: ms,
			})
			return {
				ok: exitCode === 0,
				text: formatExecResult(stdout, stderr, exitCode),
				data: { stdout, stderr, exitCode },
			}
		},
	},
]
