import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { cpSync, existsSync, readFileSync, symlinkSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import runtime from "$lib/server/core/runtime-config"
import { appRoot } from "$lib/server/core/app-root"
import { startCoreTestOwner } from "./test-core-owner"

/** Real Go process and disposable configuration, sharing only fixture data. */
export async function startTestGoHost(
	claraDirectory: string,
	options: {
		wrapperFileFixture?: string
		controlledClock?: boolean
		controlledSockets?: boolean
		port?: number
		defaultUserId?: string
		services?: { videoBaseUrl: string; inferenceGpuReleaseUrl?: string }
	} = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "clara-go-host-"))
	if (basename(claraDirectory) !== ".clara") throw new Error("Go fixture needs a real HOME/.clara directory")
	const home = dirname(claraDirectory)
	mkdirSync(join(directory, "data"))
	mkdirSync(join(directory, "apps"))
	cpSync(join(appRoot(), "package.json"), join(directory, "package.json"))
	symlinkSync(join(appRoot(), "apps/clara-ui"), join(directory, "apps/clara-ui"), "dir")
	for (const name of [
		"agents",
		"skills",
		"tools",
		"playbooks",
		"audio.json",
		"female-sounds",
		"calendar.json",
		"cooking.json",
		"llm-strings.json",
		"CONTEXT.md",
		"CONTEXT_SUBCONSCIOUS.md",
		"CONTEXT_SUBCONSCIOUS_AUTONOMY.md",
		"INNER_THOUGHT.md",
		"soul-seed.md",
	]) {
		const source = join(appRoot(), "data", name)
		if (existsSync(source)) cpSync(source, join(directory, "data", name), { recursive: true })
	}
	mkdirSync(join(directory, ".bin"))
	for (const name of ["calendar", "songya-query"]) {
		cpSync(join(appRoot(), ".bin", name), join(directory, ".bin", name))
	}
	const cooking = JSON.parse(readFileSync(join(directory, "data/cooking.json"), "utf8")) as { modelsDir: string }
	cooking.modelsDir = resolve(appRoot(), "data", cooking.modelsDir)
	writeFileSync(join(directory, "data/cooking.json"), JSON.stringify(cooking))
	if (options.wrapperFileFixture)
		writeFileSync(join(directory, "wrapper-file-fixture.html"), options.wrapperFileFixture)
	const controlledClock = options.controlledClock === true || options.controlledSockets === true
	let port = options.port ?? 0
	let child: ChildProcess
	const execution = await startCoreTestOwner(spawn, claraDirectory)
	const remote = Object.values(networkInterfaces())
		.flat()
		.find((address) => address?.family === "IPv4" && !address.internal)?.address
	async function launch() {
		writeFileSync(
			join(directory, "data/runtime.json"),
			JSON.stringify({
				media: runtime.media,
				services: options.services,
				server: {
					hostname: "0.0.0.0",
					port,
					defaultUserId: options.defaultUserId ?? "user-1",
					internalMediaBaseUrl: runtime.server.internalMediaBaseUrl,
				},
			}),
		)
		child = spawn(
			resolve(controlledClock ? ".bin/core-test-host" : ".bin/core"),
			controlledClock ? ["-test.run=^TestCoreClockHost$", "--", "--clock-host"] : [],
			{
				cwd: directory,
				// Give only the fixture child its disposable home; the parent is unchanged.
				env: { ...process.env, HOME: home },
				stdio: ["ignore", "ignore", "pipe"],
			},
		)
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
		await execution.observeCore(child.pid!)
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
		await execution.close()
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
		async sockets(open: boolean) {
			const response = await fetch(this.url + "/_test/sockets", {
				method: "POST",
				body: JSON.stringify({ open }),
			})
			if (!response.ok) throw new Error("Native fixture socket control unavailable")
		},
		async restart(signal: NodeJS.Signals = "SIGTERM") {
			await stop(signal)
			await launch()
		},
		async close() {
			try {
				await stop("SIGTERM")
				await execution.close()
			} finally {
				rmSync(directory, { recursive: true, force: true })
			}
		},
	}
}
