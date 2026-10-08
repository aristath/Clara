import { spawn, type ChildProcess } from "node:child_process"
import { errorMessage } from "@clara/shared"

const MAX_BUFFER = 8 * 1024 * 1024
const STOP_GRACE_MS = 250

export interface ShellExecResult {
	stdout: string
	stderr: string
	exitCode: number | null
	timedOut: boolean
	signal: string | null
	cancelled?: boolean
}

/** Own the shell's process group so cancellation cannot leave its children working. */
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
	return new Promise((resolve) => {
		const grouped = process.platform !== "win32"
		let child: ChildProcess
		try {
			child = spawn(command, {
				shell: true,
				detached: grouped,
				cwd: opts.cwd === "" ? undefined : opts.cwd,
				env: opts.env ? { ...process.env, ...opts.env } : undefined,
				stdio: ["ignore", "pipe", "pipe"],
			})
		} catch (error) {
			resolve({ stdout: "", stderr: errorMessage(error), exitCode: null, timedOut: false, signal: null })
			return
		}
		const stdout: Buffer[] = [],
			stderr: Buffer[] = []
		let stdoutBytes = 0,
			stderrBytes = 0
		let reason: "cancelled" | "timeout" | "overflow" | undefined
		let failure = ""
		let closed = false,
			cleanupFinished = true
		let exitCode: number | null = null,
			exitSignal: string | null = null
		let timeout: ReturnType<typeof setTimeout> | undefined
		const finish = () => {
			if (!closed || !cleanupFinished) return
			if (timeout) clearTimeout(timeout)
			opts.signal?.removeEventListener("abort", abort)
			resolve({
				stdout: Buffer.concat(stdout).toString("utf8"),
				stderr: Buffer.concat(stderr).toString("utf8") || failure,
				exitCode: reason ? null : exitCode,
				timedOut: reason === "timeout",
				signal: exitSignal,
				...(reason === "cancelled" ? { cancelled: true } : {}),
			})
		}
		const kill = (signal: NodeJS.Signals) => {
			try {
				if (grouped && child.pid) process.kill(-child.pid, signal)
				else child.kill(signal)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") failure = errorMessage(error)
			}
		}
		const stop = (why: typeof reason) => {
			if (reason || closed) return
			reason = why
			cleanupFinished = false
			failure =
				why === "cancelled"
					? "The operation was aborted"
					: why === "timeout"
						? "Command timed out"
						: "Command output exceeded 8 MiB"
			kill("SIGTERM")
			// Keep the cleanup timer even if the shell exits: a child can ignore SIGTERM
			// and close its output streams while remaining in the shell's process group.
			setTimeout(() => {
				kill("SIGKILL")
				cleanupFinished = true
				finish()
			}, STOP_GRACE_MS)
		}
		const abort = () => stop("cancelled")
		const capture = (stream: "stdout" | "stderr", chunk: Buffer) => {
			const bytes = stream === "stdout" ? stdoutBytes : stderrBytes
			const room = Math.max(0, MAX_BUFFER - bytes)
			if (room) (stream === "stdout" ? stdout : stderr).push(chunk.subarray(0, room))
			if (stream === "stdout") stdoutBytes += chunk.length
			else stderrBytes += chunk.length
			if (bytes + chunk.length > MAX_BUFFER) stop("overflow")
		}
		child.stdout?.on("data", (chunk: Buffer) => capture("stdout", chunk))
		child.stderr?.on("data", (chunk: Buffer) => capture("stderr", chunk))
		child.on("error", (error) => {
			failure = errorMessage(error)
		})
		child.on("close", (code, signal) => {
			closed = true
			exitCode = code
			exitSignal = signal
			finish()
		})
		opts.signal?.addEventListener("abort", abort, { once: true })
		if (opts.timeoutMs && opts.timeoutMs > 0) timeout = setTimeout(() => stop("timeout"), opts.timeoutMs)
		if (opts.signal?.aborted) abort()
	})
}
