import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, openSync, closeSync, writeSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { currentUserId, userDataDir } from "../core/users"
import { appRoot } from "../core/app-root"
import type { ToolResult } from "../tools/types"

const INLINE_BYTES = 64 * 1024
interface ProcessSession {
	id: string
	userId: string
	command: string[]
	child: ChildProcessWithoutNullStreams
	stdout: string
	stderr: string
	stdoutTail: string
	stderrTail: string
	captureError: string | null
	stdoutBytes: number
	stderrBytes: number
	stdoutPath: string
	stderrPath: string
	exitCode: number | null
	signal: string | null
	reason: "timeout" | "cancelled" | null
	running: boolean
	completed: Promise<void>
	timer: ReturnType<typeof setTimeout>
	startedAt: number
}
const sessions = new Map<string, ProcessSession>()

export interface HimalayaRunOptions {
	stdin?: string
	stdin_base64?: string
	timeout_seconds?: number
	background?: boolean
	cwd?: string
	interactive?: boolean
}

export function himalayaBinary(): string {
	if (process.env.CLARA_HIMALAYA_BIN?.trim()) return process.env.CLARA_HIMALAYA_BIN.trim()
	for (const path of [join(homedir(), ".local/bin/himalaya"), join(homedir(), ".cargo/bin/himalaya")])
		if (existsSync(path)) return path
	return "himalaya"
}

/** Execute argv directly. Native Himalaya owns mail semantics and backend validation. */
export async function runHimalaya(
	argv: string[],
	options: HimalayaRunOptions = {},
	signal?: AbortSignal,
): Promise<ToolResult> {
	signal?.throwIfAborted()
	for (const [key, value] of Object.entries({
		stdin: options.stdin,
		stdin_base64: options.stdin_base64,
		cwd: options.cwd,
	}))
		if (value !== undefined && (typeof value !== "string" || (key === "cwd" && value.includes("\0"))))
			throw new Error(`${key} must be a string`)
	if (options.background !== undefined && typeof options.background !== "boolean")
		throw new Error("background must be a boolean")
	if (options.stdin !== undefined && options.stdin_base64 !== undefined)
		throw new Error("Use stdin or stdin_base64, not both")
	if (options.stdin_base64 !== undefined) {
		if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(options.stdin_base64)) {
			throw new Error("stdin_base64 must be canonical Base64")
		}
	}
	const timeout = options.timeout_seconds ?? (options.interactive ? 600 : 120)
	if (!Number.isFinite(timeout) || timeout < 0) throw new Error("timeout_seconds must be a nonnegative number")
	const id = randomUUID()
	const dir = join(userDataDir(), "himalaya", "results", id)
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	const stdoutPath = join(dir, "stdout.txt")
	const stderrPath = join(dir, "stderr.txt")
	const out = openSync(stdoutPath, "wx", 0o600)
	const err = openSync(stderrPath, "wx", 0o600)
	let finish!: () => void
	const completed = new Promise<void>((resolve) => {
		finish = resolve
	})
	const binary = himalayaBinary()
	let child: ChildProcessWithoutNullStreams
	try {
		child = options.interactive
			? spawn("python3", [join(appRoot(), "scripts/clara-himalaya-pty.py"), binary, ...argv], {
					cwd: options.cwd,
					detached: true,
					stdio: "pipe",
				})
			: spawn(binary, argv, { cwd: options.cwd, detached: true, stdio: "pipe" })
	} catch (error) {
		closeSync(out)
		closeSync(err)
		throw error
	}
	const entry: ProcessSession = {
		id,
		userId: currentUserId(),
		command: argv,
		child,
		stdout: "",
		stderr: "",
		stdoutTail: "",
		stderrTail: "",
		captureError: null,
		stdoutBytes: 0,
		stderrBytes: 0,
		stdoutPath,
		stderrPath,
		exitCode: null,
		signal: null,
		reason: null,
		running: true,
		completed,
		timer: setTimeout(() => {
			/* assigned below */
		}, 0),
		startedAt: Date.now(),
	}
	clearTimeout(entry.timer)
	const deadline = Date.now() + timeout * 1000
	const scheduleTimeout = () => {
		entry.timer = setTimeout(
			() => {
				if (Date.now() < deadline) scheduleTimeout()
				else terminate(entry, "timeout")
			},
			Math.min(2 ** 31 - 1, Math.max(1, deadline - Date.now())),
		)
		entry.timer.unref()
	}
	if (timeout > 0) scheduleTimeout()
	sessions.set(id, entry)
	const previewDecoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") }
	const tailDecoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") }
	const capture = (stream: "stdout" | "stderr", fd: number, chunk: Buffer) => {
		try {
			writeSync(fd, chunk)
		} catch (error) {
			entry.captureError = error instanceof Error ? error.message : String(error)
			terminate(entry, "cancelled")
		}
		const count = stream === "stdout" ? "stdoutBytes" : "stderrBytes"
		const remaining = Math.max(0, INLINE_BYTES - entry[count])
		entry[stream] += previewDecoders[stream].write(chunk.subarray(0, remaining))
		entry[count] += chunk.length
		const tail = stream === "stdout" ? "stdoutTail" : "stderrTail"
		entry[tail] = (entry[tail] + tailDecoders[stream].write(chunk)).slice(-8192)
	}
	child.stdout.on("data", (chunk: Buffer) => capture("stdout", out, chunk))
	child.stderr.on("data", (chunk: Buffer) => capture("stderr", err, chunk))
	child.stdin.on("error", () => {
		/* child exit may close stdin before a supplied body is consumed */
	})
	child.on("error", (error) => {
		capture("stderr", err, Buffer.from(error.message))
		entry.exitCode = -1
	})
	const abort = () => terminate(entry, "cancelled")
	signal?.addEventListener("abort", abort, { once: true })
	child.on("close", (code, exitSignal) => {
		for (const stream of ["stdout", "stderr"] as const) {
			entry[stream] += previewDecoders[stream].end()
			const tail = stream === "stdout" ? "stdoutTail" : "stderrTail"
			entry[tail] = (entry[tail] + tailDecoders[stream].end()).slice(-8192)
		}
		entry.exitCode = entry.exitCode === -1 ? -1 : code
		entry.signal = exitSignal
		entry.running = false
		clearTimeout(entry.timer)
		signal?.removeEventListener("abort", abort)
		closeSync(out)
		closeSync(err)
		finish()
		// Finished process handles need not live forever; complete output stays on disk.
		const expiry = setTimeout(() => sessions.delete(id), 60 * 60 * 1000)
		expiry.unref()
	})
	if (options.stdin !== undefined) child.stdin.write(options.stdin)
	if (options.stdin_base64 !== undefined) {
		child.stdin.write(Buffer.from(options.stdin_base64, "base64"))
	}
	if (!options.interactive && !options.background) child.stdin.end()
	if (options.background || options.interactive) return snapshot(entry)
	await completed
	return snapshot(entry)
}

function terminate(entry: ProcessSession, reason: ProcessSession["reason"]) {
	if (!entry.running) return
	entry.reason = reason
	try {
		if (entry.child.pid) process.kill(-entry.child.pid, "SIGTERM")
	} catch {
		/* already exited */
	}
	const force = setTimeout(() => {
		try {
			if (entry.running && entry.child.pid) process.kill(-entry.child.pid, "SIGKILL")
		} catch {
			/* already exited */
		}
	}, 2000)
	force.unref()
}

function ownedSession(id: string): ProcessSession {
	const entry = sessions.get(id)
	if (entry?.userId !== currentUserId()) throw new Error("Himalaya process session not found")
	return entry
}

export function himalayaProcessStatus(id: string): ToolResult {
	return snapshot(ownedSession(id))
}
export function himalayaProcessInput(id: string, input: string, close = false): ToolResult {
	const entry = ownedSession(id)
	if (!entry.running) throw new Error("Himalaya process has completed")
	entry.child.stdin.write(input)
	if (close) entry.child.stdin.end()
	return snapshot(entry)
}
export async function himalayaProcessCancel(id: string): Promise<ToolResult> {
	const entry = ownedSession(id)
	terminate(entry, "cancelled")
	await entry.completed
	return snapshot(entry)
}
export async function shutdownHimalaya(): Promise<void> {
	const active = [...sessions.values()].filter((entry) => entry.running)
	for (const entry of active) terminate(entry, "cancelled")
	await Promise.all(active.map((entry) => entry.completed))
}

function snapshot(entry: ProcessSession): ToolResult {
	let output: unknown = null
	if (!entry.running && entry.stdoutBytes <= INLINE_BYTES) {
		const text = entry.stdout
		try {
			output = JSON.parse(text) as unknown
		} catch {
			try {
				const lines = text.trim().split("\n")
				if (lines.length > 1) output = lines.map((line) => JSON.parse(line) as unknown)
			} catch {
				/* plain or incomplete output */
			}
		}
	}
	const record = output && typeof output === "object" ? (output as Record<string, unknown>) : null
	const error = typeof record?.error === "string" ? record.error : null
	const sent = Boolean(error?.startsWith("Message sent, but"))
	return {
		ok: !entry.captureError && (entry.running || entry.exitCode === 0),
		text: entry.running
			? `Himalaya process ${entry.id} is running.`
			: (error ??
				(entry.exitCode === 0
					? "Himalaya command completed."
					: `Himalaya command ended (${entry.reason ?? entry.exitCode ?? entry.signal}).`)),
		data: {
			processId: entry.id,
			command: entry.command,
			running: entry.running,
			startedAt: entry.startedAt,
			exitCode: entry.exitCode,
			signal: entry.signal,
			reason: entry.reason,
			output,
			stdout: entry.stdout,
			stderr: entry.stderr,
			stdoutTail: entry.stdoutTail,
			stderrTail: entry.stderrTail,
			captureError: entry.captureError,
			stdoutBytes: entry.stdoutBytes,
			stderrBytes: entry.stderrBytes,
			stdoutTruncated: entry.stdoutBytes > INLINE_BYTES,
			stderrTruncated: entry.stderrBytes > INLINE_BYTES,
			stdoutPath: entry.stdoutPath,
			stderrPath: entry.stderrPath,
			...(sent ? { sent: true, saveCopyFailed: true } : {}),
		},
		artifacts: [
			{ type: "file", path: entry.stdoutPath },
			{ type: "file", path: entry.stderrPath },
		],
	}
}
