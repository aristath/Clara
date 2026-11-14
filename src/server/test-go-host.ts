import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import {
	cpSync,
	existsSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { networkInterfaces, tmpdir } from "node:os"
import { basename, delimiter, dirname, join, resolve, relative, isAbsolute } from "node:path"
import type runtimeConfig from "../../data/runtime.json"

const appRoot = () => resolve(import.meta.dirname, "../..")
const runtime = JSON.parse(readFileSync(join(appRoot(), "data/runtime.json"), "utf8")) as typeof runtimeConfig
import { startCoreTestOwner, fixtureRequest } from "./test-core-owner"

export function requireUnownedTestRoot(claraDirectory: string): void {
	if (basename(claraDirectory) !== ".clara") throw new Error("Go fixture needs a real HOME/.clara directory")
	const disposable = relative(realpathSync(tmpdir()), realpathSync(claraDirectory))
	if (!disposable || disposable === ".." || disposable.startsWith("../") || isAbsolute(disposable))
		throw new Error("Go fixture requires disposable storage")
	if (existsSync(join(claraDirectory, "core.sock")) || existsSync(join(claraDirectory, "execution.sock")))
		throw new Error("Go fixture storage already has an owner")
}

/** Real Go process and disposable configuration, sharing only fixture data. */
export async function startTestGoHost(
	claraDirectory: string,
	options: {
		wrapperFileFixture?: string
		browserControls?: boolean
		observationRelay?: boolean
		port?: number
		defaultUserId?: string
		services?: { videoBaseUrl: string; inferenceGpuReleaseUrl?: string }
	} = {},
) {
	requireUnownedTestRoot(claraDirectory)
	const directory = mkdtempSync(join(tmpdir(), "clara-go-host-"))
	let child: ChildProcess
	let execution: Awaited<ReturnType<typeof startCoreTestOwner>> | undefined
	async function stop(signal: NodeJS.Signals) {
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
		const exited = once(child, "exit")
		child.kill(signal)
		await exited
	}
	async function cleanup(signal: NodeJS.Signals) {
		try {
			try {
				await stop(signal)
			} finally {
				await execution?.close()
			}
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	}
	try {
		const home = dirname(claraDirectory)
		// Browser tooling keeps its own environment. Native roles and their
		// children get only the programs these fixtures actually exercise.
		const programs = join(directory, "programs")
		mkdirSync(programs)
		for (const name of ["bash", "sh", "cat", "grep", "readlink", "stty", "tty", "python3", "ffmpeg", "ffprobe"]) {
			const path = process.env.PATH?.split(delimiter)
				.map((directory) => join(directory, name))
				.find(existsSync)
			if (path) symlinkSync(realpathSync(path), join(programs, name))
		}
		const environment = { ...process.env, HOME: home, PATH: programs }
		writeFileSync(join(home, ".bash_profile"), `export PATH='${programs.replaceAll("'", "'\\''")}'\n`)
		mkdirSync(join(claraDirectory, "shared"), { recursive: true })
		try {
			writeFileSync(
				join(claraDirectory, "shared/settings.json"),
				JSON.stringify({
					llmBaseUrl: "http://127.0.0.1:1/v1",
					mcpServers: [],
					memoryContext: { enabled: false },
					soulUpdate: { enabled: false },
					subconsciousEnabled: false,
				}),
				{ flag: "wx", mode: 0o600 },
			)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
		}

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
		const controlledClock = options.browserControls === true
		let port = options.port ?? 0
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
			execution ??= await startCoreTestOwner(claraDirectory, {
				cwd: directory,
				env: environment,
				observationRelay: options.observationRelay === true,
			})
			child = spawn(
				resolve(controlledClock ? ".bin/core-test-host" : ".bin/core"),
				controlledClock ? ["-test.run=^TestCoreClockHost$", "--", "--clock-host"] : [],
				{
					cwd: directory,
					// Give only the fixture child its disposable home; the parent is unchanged.
					env: environment,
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

		await launch()
		return {
			effects: execution!.effects,
			// Raw test inspection only. Public APIs own writes and their recovery.
			domain<T>(input: Record<string, unknown>) {
				return fixtureRequest<T>(join(claraDirectory, "core.sock"), "/_clara/domains", input)
			},
			get pid() {
				return child.pid
			},
			get executionPid() {
				return execution!.pid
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
				await cleanup("SIGTERM")
			},
		}
	} catch (error) {
		await cleanup("SIGKILL")
		throw error
	}
}
