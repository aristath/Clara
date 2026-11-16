import { createServer, request } from "node:http"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { encodeGoValues, decodeGoValues, type SpecialNumber } from "../lib/server/core/go-values"

// Ordinary async fixture HTTP. No worker, synchronous bridge, continuation
// evaluator, retry or application state lives in this client.
export function fixtureRequest<T>(socketPath: string, path: string, value: Record<string, unknown>): Promise<T> {
	return new Promise((resolve, reject) => {
		const body = JSON.stringify(encodeGoValues(value))
		const call = request(
			{
				socketPath,
				path,
				method: "POST",
				headers: { "content-type": "application/json", "x-clara-proxy-owner": "1" },
			},
			(response) => {
				const chunks: Uint8Array[] = []
				response.on("data", (chunk: Uint8Array) => chunks.push(Buffer.from(chunk)))
				response.on("error", reject)
				response.on("end", () => {
					try {
						const reply = decodeGoValues(JSON.parse(Buffer.concat(chunks).toString())) as {
							value: T & { numbers?: SpecialNumber[] }
							error?: string
						}
						if (response.statusCode !== 200 || reply.error !== undefined || !Object.hasOwn(reply, "value"))
							throw new Error(
								reply.error ??
									`Fixture owner unavailable (${response.statusCode}); request was not replayed`,
							)
						resolve(
							reply.value && typeof reply.value === "object" ? decodeGoValues(reply.value) : reply.value,
						)
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)))
					}
				})
			},
		)
		call.on("error", reject)
		call.end(body)
	})
}

let current: { effects<T>(action: string, args?: unknown, user?: string): Promise<T> } | undefined
export function fixtureEffect<T>(action: string, args?: unknown, user = "user-1"): Promise<T> {
	if (!current) throw new Error("Start the disposable native fixture first")
	return current.effects<T>(action, args, user)
}

/** The retained native process survives actual Core loss in browser tests. */
export async function startCoreTestOwner(
	nativeRoot: string,
	options: { cwd: string; env: NodeJS.ProcessEnv; observationRelay: boolean },
) {
	const directory = mkdtempSync(join(tmpdir(), "clara-core-owner-fixture-"))
	const socketPath = join(nativeRoot, "execution.sock"),
		effectSocket = join(directory, "effects.sock")
	const effects = createServer((incoming, outgoing) => {
		void (async () => {
			const chunks: Uint8Array[] = []
			for await (const chunk of incoming) chunks.push(Buffer.from(chunk as Uint8Array))
			const input = decodeGoValues(JSON.parse(Buffer.concat(chunks).toString())) as {
				action: string
				userId: string
				args?: Record<string, unknown>
			}
			let value: unknown
			if (input.action === "domainObservations") {
				const { nativeObservation } = await import("./native-observation-test-support")
				value = await nativeObservation(input.args, input.userId)
			} else if (
				input.action === "jobProvider" ||
				(input.action === "contextProvider" && input.args?.provider === "playbook-transport")
			) {
				value = await fixture.effects(input.action, input.args, input.userId)
			} else throw new Error("Unknown fixture observation")
			outgoing.setHeader("content-type", "application/json")
			outgoing.end(JSON.stringify(encodeGoValues({ value })))
		})().catch((error) => {
			outgoing.writeHead(500, { "content-type": "application/json" })
			outgoing.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
		})
	})
	let diagnostic = ""
	const child = spawn(
		resolve(options.observationRelay ? ".bin/core-test-owner" : ".bin/core"),
		options.observationRelay
			? ["--socket", socketPath, "--leaves", effectSocket, "--root", nativeRoot]
			: ["--execution-provider"],
		{ cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] },
	)
	const fixture = {
		get pid() {
			return child.pid
		},
		effects<T>(this: void, action: string, args?: unknown, user = "user-1") {
			return fixtureRequest<T>(socketPath, "/_clara/effects", { action, userId: user, args })
		},
		async observeCore(pid: number) {
			if (options.observationRelay)
				await fixtureRequest(socketPath, "/_clara/effects", { op: "_test_observer", pid })
		},
		async close() {
			if (child.exitCode === null && child.signalCode === null) {
				const exited = once(child, "exit")
				child.kill("SIGTERM")
				await exited
			}
			if (effects.listening)
				await new Promise<void>((resolve, reject) => {
					effects.close((error) => (error ? reject(error) : resolve()))
					effects.closeAllConnections()
				})
			if (current === fixture) current = undefined
			rmSync(directory, { recursive: true, force: true })
			if (child.exitCode !== 0) throw new Error(`Native fixture did not drain cleanly: ${diagnostic}`)
		},
	}
	try {
		await new Promise<void>((resolve, reject) => {
			let output = ""
			const timer = setTimeout(() => reject(new Error(`Native fixture did not listen: ${diagnostic}`)), 10000)
			child.once("error", (error) => {
				clearTimeout(timer)
				reject(error)
			})
			child.once("exit", () => {
				clearTimeout(timer)
				reject(new Error(`Native fixture exited: ${diagnostic}`))
			})
			child.stderr.on("data", (data: Buffer) => {
				diagnostic = (diagnostic + data.toString()).slice(-20000)
				if (!options.observationRelay && diagnostic.includes("Clara native execution owner listening")) {
					clearTimeout(timer)
					resolve()
				}
			})
			child.stdout.on("data", (data: Buffer) => {
				output = (output + data.toString()).slice(-2000)
				if (/CORE_TEST_OWNER (.+)/.test(output)) {
					clearTimeout(timer)
					resolve()
				}
			})
		})
		if (options.observationRelay)
			await new Promise<void>((resolve, reject) => {
				effects.once("error", reject)
				effects.listen(effectSocket, resolve)
			})
		current = fixture
		return fixture
	} catch (error) {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = once(child, "exit")
			child.kill("SIGKILL")
			await exited
		}
		if (effects.listening) await new Promise<void>((resolve) => effects.close(() => resolve()))
		rmSync(directory, { recursive: true, force: true })
		throw error
	}
}
