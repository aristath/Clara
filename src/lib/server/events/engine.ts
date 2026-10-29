import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

interface CalendarConfig {
	sync?: import("../calendar/sync").CalendarSyncConfig
	timeZone: string
	maxRequestBytes: number
	maxResponseBytes: number
	pageSize: number
}
export function calendarConfig(): CalendarConfig {
	const config = JSON.parse(readFileSync(resolve("data/calendar.json"), "utf8")) as CalendarConfig
	new Intl.DateTimeFormat("en", { timeZone: config.timeZone })
	if (!config.timeZone) throw new Error("Calendar config requires timeZone")
	if (
		![config.maxRequestBytes, config.maxResponseBytes, config.pageSize].every(
			(n) => Number.isSafeInteger(n) && n > 0,
		)
	)
		throw new Error("Calendar config requires positive byte safeguards and pageSize")
	return config
}

/** Independent requests keep cancellation local, including a stalled library
 * iterator. All date work happens outside Node's event loop; no sync spawning. */
export function calendarQuery<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
	signal?.throwIfAborted()
	const config = calendarConfig()
	const input = JSON.stringify(request)
	if (Buffer.byteLength(input) > config.maxRequestBytes)
		return Promise.reject(new Error("Calendar request exceeds configured byte safeguard"))
	return new Promise((resolveResult, reject) => {
		const child = spawn(resolve(".bin/calendar"), [resolve("data/calendar.json")], {
			stdio: ["pipe", "pipe", "pipe"],
		})
		const chunks: Buffer[] = []
		let bytes = 0,
			diagnostic = "",
			settled = false
		const finish = (error?: Error, result?: T) => {
			if (settled) return
			settled = true
			signal?.removeEventListener("abort", abort)
			if (error) {
				child.kill("SIGKILL")
				reject(error)
			} else resolveResult(result!)
		}
		const abort = () => finish(new Error("Calendar operation cancelled"))
		signal?.addEventListener("abort", abort, { once: true })
		if (signal?.aborted) {
			abort()
			return
		}
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length
			if (bytes > config.maxResponseBytes) {
				finish(new Error("Calendar response exceeds configured byte safeguard"))
				return
			}
			chunks.push(chunk)
		})
		child.stderr.on("data", (chunk: Buffer) => {
			diagnostic = (diagnostic + chunk.toString("utf8")).slice(-1_048_576)
		})
		child.stdin.on("error", (error) => finish(error))
		child.once("error", (error) => finish(error))
		child.once("close", (code) => {
			if (settled) return
			if (code !== 0) {
				try {
					diagnostic = (JSON.parse(diagnostic) as { error: string }).error
				} catch {
					/* Preserve decoder/compiler diagnostics. */
				}
				finish(new Error(diagnostic.trim() || "Calendar engine exited"))
				return
			}
			try {
				finish(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8")) as T)
			} catch {
				finish(new Error("Calendar engine returned invalid JSON"))
			}
		})
		child.stdin.end(input)
	})
}
