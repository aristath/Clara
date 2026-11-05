import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export async function startCoreTestOwner(createProcess: typeof spawn = spawn) {
	const directory = mkdtempSync(join(tmpdir(), "clara-core-owner-fixture-"))
	const socketPath = join(directory, "owner.sock")
	const create = () =>
		createProcess(resolve(".bin/core-test-owner"), ["--socket", socketPath], { stdio: ["pipe", "pipe", "pipe"] })
	let child: ReturnType<typeof create>
	async function launch() {
		child = create()
		let diagnostic = "",
			output = ""
		child.stderr.on("data", (data: Buffer) => {
			diagnostic = (diagnostic + data.toString()).slice(-2000)
		})
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`Core test owner did not listen: ${diagnostic}`)), 10000)
			child.once("error", (error) => {
				clearTimeout(timer)
				reject(error)
			})
			child.once("exit", () => {
				clearTimeout(timer)
				reject(new Error(`Core test owner exited: ${diagnostic}`))
			})
			child.stdout.on("data", (data: Buffer) => {
				output = (output + data.toString()).slice(-2000)
				if (/CORE_TEST_OWNER (.+)/.test(output)) {
					clearTimeout(timer)
					resolve()
				}
			})
		})
	}
	async function stop(signal: NodeJS.Signals) {
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
		const closed = once(child, "exit")
		child.kill(signal)
		await closed
	}
	try {
		await launch()
	} catch (error) {
		await stop("SIGKILL")
		rmSync(directory, { recursive: true, force: true })
		throw error
	}
	return {
		socketPath,
		get pid() {
			return child.pid
		},
		async restart(this: void) {
			await stop("SIGTERM")
			rmSync(socketPath, { force: true })
			try {
				await launch()
			} catch (error) {
				await stop("SIGKILL")
				throw error
			}
		},
		async close(this: void) {
			await stop("SIGTERM")
			rmSync(directory, { recursive: true, force: true })
		},
	}
}
