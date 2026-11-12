import { createServer, request as httpRequest } from "node:http"
import { spawn } from "node:child_process"
import { once } from "node:events"
import {
	constants,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"

export async function startCoreTestOwner(createProcess: typeof spawn = spawn, nativeRoot?: string) {
	const directory = mkdtempSync(join(tmpdir(), "clara-core-owner-fixture-"))
	const socketPath = join(directory, "owner.sock")
	const effectSocket = join(directory, "effects.sock")
	const nativeSocketPath = nativeRoot ? join(nativeRoot, "execution.sock") : join(directory, "native.sock")
	const roots = new Map<string, { appRoot: string; effectSocket?: string }>()
	const effects = createServer((incoming, outgoing) => {
		void (async () => {
			try {
				const chunks: Buffer[] = []
				for await (const chunk of incoming as AsyncIterable<Buffer | string>)
					chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
				const input = JSON.parse(Buffer.concat(chunks).toString()) as {
					action: string
					userId: string
					args?: Record<string, unknown>
				}
				let response: Response
				if (
					input.action === "domainObservations" ||
					input.action === "jobProvider" ||
					(input.action === "contextProvider" && input.args?.provider === "playbook-transport")
				) {
					const { nativeObservation } = await import("./native-observation-test-support")
					const { nativePlaybookTransport } = await import("./native-playbook-test-support")
					const { executionEffectAsync } = await import("../lib/server/core/execution-client")
					const { runWithUserContext } = await import("../lib/server/core/users")
					const { decodeGoValues, encodeGoValues } = await import("../lib/server/core/go-values")
					decodeGoValues(input)
					response = Response.json(
						encodeGoValues({
							value: await runWithUserContext(input.userId, () =>
								input.action === "domainObservations"
									? nativeObservation(input.args)
									: input.action === "jobProvider"
										? executionEffectAsync("jobProvider", input.args)
										: nativePlaybookTransport(input.args!),
							),
						}),
					)
				} else response = Response.json({ error: "Unknown fixture effect" }, { status: 404 })
				await effectReply?.(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
				outgoing.writeHead(response.status, Object.fromEntries(response.headers))
				outgoing.end(Buffer.from(await response.arrayBuffer()))
			} catch (error) {
				outgoing.writeHead(500, { "Content-Type": "application/json" })
				outgoing.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
			}
		})()
	})
	let servingEffects: Promise<void> | undefined
	async function send(input: Record<string, unknown>, native = false): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const call = httpRequest(
				{
					socketPath: native ? nativeSocketPath : socketPath,
					path: native ? "/_clara/effects" : "/_clara/domains",
					method: "POST",
					headers: { "content-type": "application/json", "x-clara-proxy-owner": "1" },
				},
				(response) => {
					let text = ""
					response.setEncoding("utf8")
					response.on("data", (chunk) => {
						text += chunk
					})
					response.on("error", reject)
					response.on("end", () =>
						response.statusCode === 200
							? resolve()
							: reject(new Error(`Fixture owner: ${response.statusCode} ${text}`)),
					)
				},
			)
			call.on("error", reject)
			call.end(JSON.stringify(input))
		})
	}
	const create = (native: boolean) =>
		createProcess(
			resolve(".bin/core-test-owner"),
			[
				"--socket",
				native ? nativeSocketPath : socketPath,
				...(native
					? ["--native", "--leaves", effectSocket, ...(nativeRoot ? ["--root", nativeRoot] : [])]
					: ["--native-socket", nativeSocketPath]),
			],
			{ stdio: ["pipe", "pipe", "pipe"] },
		)
	let child: ReturnType<typeof create> | undefined
	let nativeChild: ReturnType<typeof create> | undefined
	let diagnostic = ""
	async function launch(native = false) {
		const current = create(native)
		if (native) nativeChild = current
		else child = current
		diagnostic = ""
		let output = ""
		current.stderr.on("data", (data: Buffer) => {
			diagnostic = (diagnostic + data.toString()).slice(-20000)
		})
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`Core test owner did not listen: ${diagnostic}`)), 10000)
			current.once("error", (error) => {
				clearTimeout(timer)
				reject(error)
			})
			current.once("exit", () => {
				clearTimeout(timer)
				reject(new Error(`Core test owner exited: ${diagnostic}`))
			})
			current.stdout.on("data", (data: Buffer) => {
				output = (output + data.toString()).slice(-2000)
				if (/CORE_TEST_OWNER (.+)/.test(output)) {
					clearTimeout(timer)
					resolve()
				}
			})
		})
	}
	async function stop(signal: NodeJS.Signals, current = child) {
		if (!current?.pid || current.exitCode !== null || current.signalCode !== null) return
		const closed = once(current, "exit")
		current.kill(signal)
		await closed
	}
	try {
		await launch(true)
		if (!nativeRoot) await launch()
	} catch (error) {
		await stop("SIGKILL")
		if (nativeChild) await stop("SIGKILL", nativeChild)
		rmSync(directory, { recursive: true, force: true })
		throw error
	}
	const fixture = {
		socketPath,
		nativeSocketPath,
		rememberRoot(root: string, appRoot: string) {
			const known = roots.get(root)
			if (known) return known.appRoot
			// An explicitly disposable app already owns its mutable configuration.
			// Keep its live edits visible instead of making another configuration copy.
			const temporary = relative(tmpdir(), appRoot)
			if (temporary && temporary !== ".." && !temporary.startsWith("../") && !isAbsolute(temporary)) {
				roots.set(root, { appRoot })
				return appRoot
			}
			// Native owners read actual configuration files. Each disposable root gets
			// its own copy, so codec doubles cannot modify checkout/runtime settings.
			const local = mkdtempSync(join(directory, "application-"))
			cpSync(join(appRoot, "data"), join(local, "data"), { recursive: true, mode: constants.COPYFILE_FICLONE })
			for (const name of ["scripts", "docs"])
				cpSync(join(appRoot, name), join(local, name), { recursive: true, mode: constants.COPYFILE_FICLONE })
			mkdirSync(join(local, ".bin"))
			for (const name of ["calendar", "songya-query"]) {
				const source = join(appRoot, ".bin", name)
				if (existsSync(source)) cpSync(source, join(local, ".bin", name), { mode: constants.COPYFILE_FICLONE })
			}
			roots.set(root, { appRoot: local })
			return local
		},
		appRoot(root: string) {
			const known = roots.get(root)
			if (!known) throw new Error("Disposable application is not open")
			return known.appRoot
		},
		configureMedia(root: string, media: unknown) {
			const known = roots.get(root)
			if (!known) return
			const path = join(known.appRoot, "data/runtime.json")
			const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
			const next = JSON.stringify({ ...data, media })
			if (next === JSON.stringify(data)) return
			writeFileSync(path + ".next", next)
			renameSync(path + ".next", path)
		},
		forgetRoot(root: string) {
			roots.delete(root)
		},
		async openRoot(root: string, appRoot: string) {
			roots.set(root, { ...roots.get(root), appRoot })
			if (!nativeRoot) await send({ op: "_test_open_root", _testRoot: root, appRoot })
		},
		async enableEffects(root: string, callbackSocket = effectSocket) {
			if (callbackSocket === effectSocket) {
				servingEffects ??= new Promise<void>((resolve, reject) => {
					effects.once("error", reject)
					effects.listen(effectSocket, () => {
						effects.off("error", reject)
						resolve()
					})
				})
					.then(() => {
						effects.unref()
					})
					.catch((error: unknown) => {
						servingEffects = undefined
						throw error
					})
				await servingEffects
			}
			if (!nativeRoot) await send({ op: "_test_enable_effects", _testRoot: root, effectSocket: callbackSocket })
			await send({ op: "_test_enable_effects", _testRoot: root, effectSocket: callbackSocket }, true)
			const known = roots.get(root)
			if (known) known.effectSocket = callbackSocket
		},
		async observeCore(pid: number) {
			if (!nativeRoot) throw new Error("A native browser fixture needs its disposable root")
			await send({ op: "_test_observer", _testRoot: nativeRoot, pid }, true)
		},
		get diagnostic() {
			return diagnostic
		},
		get pid() {
			return child?.pid
		},
		async restartNative(this: void, signal: NodeJS.Signals = "SIGTERM") {
			await stop(signal, nativeChild)
			await launch(true)
			for (const [root, known] of roots) {
				if (!existsSync(root)) continue
				if (known.effectSocket)
					await send({ op: "_test_enable_effects", _testRoot: root, effectSocket: known.effectSocket }, true)
				await send({ action: "jobProvider", userId: "user-1", args: { command: "list" }, _testRoot: root }, true)
			}
		},
		async restart(this: void, signal: NodeJS.Signals = "SIGTERM") {
			if (nativeRoot) throw new Error("Restart the actual Go front door independently of its retained owner")
			await stop(signal)
			rmSync(socketPath, { force: true })
			try {
				await launch()
				for (const [root, known] of roots) {
					await send({ op: "_test_open_root", _testRoot: root, appRoot: known.appRoot })
					if (known.effectSocket)
						await send({ op: "_test_enable_effects", _testRoot: root, effectSocket: known.effectSocket })
				}
			} catch (error) {
				await stop("SIGKILL")
				throw error
			}
		},
		async close(this: void) {
			await stop("SIGTERM")
			if (nativeChild) await stop("SIGTERM", nativeChild)
			if (servingEffects) {
				await servingEffects
				await new Promise<void>((resolve, reject) => {
					effects.close((error) => (error ? reject(error) : resolve()))
					effects.closeAllConnections()
				})
			}
			rmSync(directory, { recursive: true, force: true })
			if (nativeChild && nativeChild.exitCode !== 0)
				throw new Error(`Native fixture did not drain cleanly: ${diagnostic}`)
		},
	}
	;(globalThis as typeof globalThis & { [fixtureKey]?: ActiveFixture })[fixtureKey] = fixture
	if (nativeRoot) await fixture.enableEffects(nativeRoot)
	return fixture
}

let effectReply: ((request: Record<string, unknown>) => Promise<void>) | undefined
export function interceptTestCoreEffect(reply?: (request: Record<string, unknown>) => Promise<void>): void {
	effectReply = reply
}

export function configureTestCoreMedia(root: string, media: unknown) {
	currentFixture().configureMedia(root, media)
}

export function testCoreAppRoot(root: string) {
	return currentFixture().appRoot(root)
}

interface ActiveFixture {
	appRoot(root: string): string
	configureMedia(root: string, media: unknown): void
	readonly diagnostic: string
	restart(signal?: NodeJS.Signals): Promise<void>
	enableEffects(root: string, callbackSocket?: string): Promise<void>
	forgetRoot(root: string): void
	restartNative(signal?: NodeJS.Signals): Promise<void>
	openRoot(root: string, appRoot: string): Promise<void>
	readonly pid: number | undefined
}
const fixtureKey = Symbol.for("clara.test-core-owner")
function currentFixture(): ActiveFixture {
	const owner = (globalThis as typeof globalThis & { [fixtureKey]?: ActiveFixture })[fixtureKey]
	if (!owner) throw new Error("Core fixture is not running")
	return owner
}
export async function restartTestCoreOwner(signal: NodeJS.Signals = "SIGKILL") {
	const owner = currentFixture()
	const before = owner.pid
	await owner.restart(signal)
	return { before, after: owner.pid }
}

export async function restartTestNativeOwner(signal: NodeJS.Signals = "SIGKILL") {
	await currentFixture().restartNative(signal)
}
export async function enableTestCoreEffects(root: string, callbackSocket?: string): Promise<void> {
	const { registerExecutionHost } = await import("../lib/server/core/domain-client")
	registerExecutionHost()
	await currentFixture().enableEffects(root, callbackSocket)
}

export async function openTestCoreRoot(root: string): Promise<void> {
	await currentFixture().openRoot(root, resolve("."))
}
export function testCoreOwnerPID(): number {
	const pid = currentFixture().pid
	if (!pid) throw new Error("Core fixture is not running")
	return pid
}

export function forgetTestCoreRoot(root: string): void {
	currentFixture().forgetRoot(root)
}

export function testCoreOwnerDiagnostic(): string {
	return currentFixture().diagnostic
}
