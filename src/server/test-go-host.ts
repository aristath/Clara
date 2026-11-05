import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { join, resolve } from "node:path"

/** Real Go process and disposable configuration, sharing only fixture data. */
export async function startTestGoHost(legacyPort: number, claraDirectory: string) {
	const directory = mkdtempSync(join(tmpdir(), "clara-go-host-"))
	const home = join(directory, "home")
	mkdirSync(home)
	mkdirSync(join(directory, "data"))
	symlinkSync(claraDirectory, join(home, ".clara"), "dir")
	let port = 0
	let child: ChildProcess
	const remote = Object.values(networkInterfaces())
		.flat()
		.find((address) => address?.family === "IPv4" && !address.internal)?.address
	async function launch() {
		writeFileSync(
			join(directory, "data/runtime.json"),
			JSON.stringify({ server: { hostname: "0.0.0.0", port, legacyPort } }),
		)
		child = spawn(resolve(".bin/core"), [], {
			cwd: directory,
			// Give only the fixture child its disposable home; the parent is unchanged.
			env: { ...process.env, HOME: home },
			stdio: ["ignore", "ignore", "pipe"],
		})
		port = await new Promise<number>((resolve, reject) => {
			let output = ""
			const timer = setTimeout(() => reject(new Error(`Go fixture did not listen: ${output}`)), 10000)
			child.once("error", (error) => {
				clearTimeout(timer)
				reject(error)
			})
			child.once("exit", () => {
				clearTimeout(timer)
				reject(new Error(`Go fixture exited: ${output}`))
			})
			child.stderr!.on("data", (chunk: Buffer) => {
				output = (output + chunk.toString()).slice(-8000)
				const match = /Clara Go listening on http:\/\/.*:(\d+)/.exec(output)
				if (match) {
					clearTimeout(timer)
					resolve(Number(match[1]))
				}
			})
		})
	}
	async function stop(signal: NodeJS.Signals) {
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
		const exited = once(child, "exit")
		child.kill(signal)
		await exited
	}
	try {
		await launch()
	} catch (error) {
		await stop("SIGKILL")
		rmSync(directory, { recursive: true, force: true })
		throw error
	}
	return {
		get pid() {
			return child.pid
		},
		get url() {
			return `http://127.0.0.1:${port}`
		},
		get remoteUrl() {
			return remote ? `http://${remote}:${port}` : null
		},
		async restart(signal: NodeJS.Signals = "SIGTERM") {
			await stop(signal)
			await launch()
		},
		async close() {
			try {
				await stop("SIGTERM")
			} finally {
				rmSync(directory, { recursive: true, force: true })
			}
		},
	}
}
