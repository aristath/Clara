import { openNativeProcess } from "./process-runtime"

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

export interface ShellExecResult {
	stdout: string
	stderr: string
	exitCode: number | null
	timedOut: boolean
	signal: string | null
	cancelled?: boolean
}

export async function runCommand(
	command: string,
	opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
): Promise<ShellExecResult> {
	if (opts.signal?.aborted)
		return {
			stdout: "",
			stderr: "The operation was aborted",
			exitCode: null,
			timedOut: false,
			signal: null,
			cancelled: true,
		}
	const native = openNativeProcess({
		command,
		cwd: opts.cwd,
		timeoutMs: opts.timeoutMs,
		env:
			opts.env &&
			Object.fromEntries(
				Object.entries(opts.env).map(([key, value]) => [key, value === undefined ? null : String(value)]),
			),
	})
	const abort = () => native.close()
	opts.signal?.addEventListener("abort", abort, { once: true })
	try {
		let result: ShellExecResult | undefined
		for await (const event of native.events) if (event.type === "result") result = event.result
		if (!result) throw new Error("Native command ended without a result; execution was not replayed")
		return result
	} finally {
		opts.signal?.removeEventListener("abort", abort)
		native.close()
	}
}
