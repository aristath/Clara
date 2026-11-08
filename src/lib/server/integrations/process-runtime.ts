import { spawn } from "node:child_process"
import { isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"
import { appRoot } from "../core/app-root"

interface ProcessEvent<T> {
	type: string
	data?: string
	exitCode?: number
	pid?: number
	birth?: string
	result?: T
}
interface CommandResult {
	stdout: string
	stderr: string
	exitCode: number | null
	timedOut: boolean
	signal: string | null
	cancelled?: boolean
}

/** Finite process transport shared by shells and exact executable invocations. */
export async function runNativeProcess<T = CommandResult>(
	request: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted()
	const native = openNativeProcess<T>(request)
	const abort = () => native.close()
	signal?.addEventListener("abort", abort, { once: true })
	try {
		let result: T | undefined
		for await (const event of native.events) if (event.type === "result") result = event.result
		if (result === undefined) throw new Error("Native command ended without a result; execution was not replayed")
		return result
	} finally {
		signal?.removeEventListener("abort", abort)
		native.close()
	}
}

/** A private invocation owns one operation. A lost reply never replays it. */
export function openNativeProcess<T = CommandResult>(
	request: Record<string, unknown>,
	name = "process-runtime",
	args: string[] = [],
) {
	const binary = isAbsolute(name) ? name : join(appRoot(), ".bin", name)
	const child = spawn(binary, args, { stdio: "pipe" })
	let details = "",
		pid = 0,
		birth = "",
		stopping = false,
		complete = false
	let force: ReturnType<typeof setTimeout> | undefined
	let admitted = false
	const finished = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject)
		child.once("close", (code) => {
			clearTimeout(force)
			resolve(code)
		})
	})
	void finished.catch(() => undefined)
	child.stderr.setEncoding("utf8")
	child.stderr.on("data", (data: string) => {
		details = (details + data).slice(-1024 * 1024)
	})
	child.stdin.on("error", () => undefined)
	const send = (value: unknown, drained?: () => void): boolean => {
		if (child.stdin.destroyed || child.stdin.writableEnded) return false
		const ready = child.stdin.write(JSON.stringify(value) + "\n")
		if (!ready && drained) child.stdin.once("drain", drained)
		return ready
	}

	const close = () => {
		if (stopping || child.exitCode !== null || child.signalCode !== null) return
		stopping = true
		send({ type: "cancel" })
		child.stdin.end()
		force = setTimeout(() => child.kill("SIGKILL"), 2000)
	}
	async function* events(): AsyncGenerator<ProcessEvent<T>> {
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
		try {
			send(request)
			for await (const line of lines) {
				const event = JSON.parse(line) as ProcessEvent<T>
				if (event.type === "started") {
					pid = event.pid ?? 0
					birth = event.birth ?? ""
					if (!stopping) {
						admitted = true
						send({ type: "admit" })
					}
				} else {
					if (event.type === (request.terminal ? "exit" : "result")) complete = true
					yield event
				}
			}
			await finished
			if (!complete)
				throw Object.assign(
					new Error(details.trim() || "Native process owner disconnected; execution was not replayed"),
					{ outcomeUnknown: true },
				)
		} catch (error) {
			throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
				outcomeUnknown: !complete && admitted,
			})
		} finally {
			lines.close()
			close()
			await finished.catch(() => null)
			if (!complete && pid && birth) {
				// Only native cleanup follows an interrupted owner, never execution.
				await new Promise<void>((resolve, reject) => {
					const command = request.ownDescendantSessions === true ? "--cleanup-descendants" : "--cleanup"
					const cleanup = spawn(binary, [command, String(pid), birth], { stdio: "ignore" })
					cleanup.once("error", (error) => reject(Object.assign(error, { outcomeUnknown: true })))
					cleanup.once("close", (status) =>
						status === 0
							? resolve()
							: reject(
									Object.assign(new Error("Interrupted process cleanup needs repair"), {
										outcomeUnknown: true,
									}),
								),
					)
				})
			}
		}
	}
	return { events: events(), send, close }
}
