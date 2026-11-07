import { createServer, request as httpRequest } from "node:http"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export async function startCoreTestOwner(createProcess: typeof spawn = spawn) {
	const directory = mkdtempSync(join(tmpdir(), "clara-core-owner-fixture-"))
	const socketPath = join(directory, "owner.sock")
	const effectSocket = join(directory, "effects.sock")
	const roots = new Map<string, { appRoot: string; effectSocket?: string }>()
	const effects = createServer((incoming, outgoing) => {
		void (async () => {
			try {
				const chunks: Buffer[] = []
				for await (const chunk of incoming as AsyncIterable<Buffer | string>)
					chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
				const { ownerEffect } = await import("./owner-effects")
				const response = await ownerEffect(
					new Request("http://fixture/_clara/effects", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: Buffer.concat(chunks),
					}),
				)
				await effectReply?.(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
				outgoing.writeHead(response.status, Object.fromEntries(response.headers))
				outgoing.end(Buffer.from(await response.arrayBuffer()))
			} catch (error) {
				outgoing.writeHead(500, { "Content-Type": "application/json" })
				outgoing.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
			}
		})()
	})
	let servingEffects = false
	async function send(input: Record<string, unknown>): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const call = httpRequest(
				{
					socketPath,
					path: "/_clara/domains",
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
	const create = () =>
		createProcess(resolve(".bin/core-test-owner"), ["--socket", socketPath], { stdio: ["pipe", "pipe", "pipe"] })
	let child: ReturnType<typeof create>
	let diagnostic = ""
	async function launch() {
		child = create()
		diagnostic = ""
		let output = ""
		child.stderr.on("data", (data: Buffer) => {
			diagnostic = (diagnostic + data.toString()).slice(-20000)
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
	const fixture = {
		socketPath,
		rememberRoot(root: string, appRoot: string) {
			roots.set(root, { ...roots.get(root), appRoot })
		},
		forgetRoot(root: string) {
			roots.delete(root)
		},
		async openRoot(root: string, appRoot: string) {
			roots.set(root, { ...roots.get(root), appRoot })
			await send({ op: "_test_open_root", _testRoot: root, appRoot })
		},
		async enableEffects(root: string, callbackSocket = effectSocket) {
			if (!servingEffects && callbackSocket === effectSocket) {
				await new Promise<void>((resolve, reject) => {
					effects.once("error", reject)
					effects.listen(effectSocket, () => {
						effects.off("error", reject)
						resolve()
					})
				})
				effects.unref()
				servingEffects = true
			}
			await send({ op: "_test_enable_effects", _testRoot: root, effectSocket: callbackSocket })
			const known = roots.get(root)
			if (known) known.effectSocket = callbackSocket
		},
		get diagnostic() {
			return diagnostic
		},
		get pid() {
			return child.pid
		},
		async restart(this: void, signal: NodeJS.Signals = "SIGTERM") {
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
			if (servingEffects)
				await new Promise<void>((resolve, reject) => {
					effects.close((error) => (error ? reject(error) : resolve()))
					effects.closeAllConnections()
				})
			rmSync(directory, { recursive: true, force: true })
		},
	}
	;(globalThis as typeof globalThis & { [fixtureKey]?: ActiveFixture })[fixtureKey] = fixture
	return fixture
}

let effectReply: ((request: Record<string, unknown>) => Promise<void>) | undefined
export function interceptTestCoreEffect(reply?: (request: Record<string, unknown>) => Promise<void>): void {
	effectReply = reply
}

interface ActiveFixture {
	readonly diagnostic: string
	restart(signal?: NodeJS.Signals): Promise<void>
	enableEffects(root: string, callbackSocket?: string): Promise<void>
	forgetRoot(root: string): void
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
