import { spawn, type ChildProcess } from "node:child_process"
import { request } from "node:http"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { expect, it, vi } from "vitest"
import { openTestCoreRoot, forgetTestCoreRoot, enableTestCoreEffects } from "./test-core-owner"
import type { ToolJob } from "$lib/server/tools/jobs/model"

async function provider(home: string) {
	const socket = join(home, "provider.sock")
	const source = `
		import { createServer as createViteServer } from ${JSON.stringify(pathToFileURL(resolve("node_modules/vite/dist/node/index.js")).href)};
		import { createServer } from 'node:http';
		const vite = await createViteServer({root:process.cwd(), server:{middlewareMode:true,watch:null,hmr:false}, appType:'custom'});
		const {ownerEffect} = await vite.ssrLoadModule('/src/server/owner-effects.ts');
		const context = await vite.ssrLoadModule('/src/lib/server/core/domain-client.ts');
		context.registerExecutionHost();
		const server = createServer(async (incoming,outgoing) => {
			try {
				const chunks=[];
				for await (const chunk of incoming) chunks.push(chunk);
				const reply=await ownerEffect(new Request('http://fixture/_clara/effects',{method:'POST',headers:{'Content-Type':'application/json'},body:Buffer.concat(chunks)}));
				outgoing.writeHead(reply.status,Object.fromEntries(reply.headers));
				outgoing.end(Buffer.from(await reply.arrayBuffer()));
			} catch (error) {outgoing.writeHead(500);outgoing.end(JSON.stringify({error:String(error)}));}
		});
		server.listen(${JSON.stringify(socket)},()=>console.log('PROVIDER_READY '+context.executionHostIdentity));
	`
	const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
		cwd: resolve("."),
		// Only this fixture child receives a disposable home. Application settings remain JSON files.
		env: { ...process.env, HOME: home },
		stdio: ["ignore", "pipe", "pipe"],
	})
	let diagnostic = ""
	child.stderr.on("data", (chunk: Buffer) => {
		diagnostic = (diagnostic + chunk.toString()).slice(-16000)
	})
	try {
		const host = await new Promise<string>((resolve, reject) => {
			let output = ""
			const timeout = setTimeout(() => reject(new Error(`Provider did not listen: ${diagnostic}`)), 15000)
			child.once("error", (error) => {
				clearTimeout(timeout)
				reject(error)
			})
			child.once("exit", () => {
				clearTimeout(timeout)
				reject(new Error(`Provider exited: ${diagnostic}`))
			})
			child.stdout.on("data", (chunk: Buffer) => {
				output += chunk.toString()
				const match = /PROVIDER_READY (\S+)/.exec(output)
				if (match) {
					clearTimeout(timeout)
					resolve(match[1])
				}
			})
		})
		return { child, host, socket, diagnostic: () => diagnostic }
	} catch (error) {
		await kill(child)
		throw error
	}
}
async function kill(child?: ChildProcess) {
	if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
	const exited = once(child, "exit")
	child.kill("SIGKILL")
	await exited
}
function query<T>(root: string, fields: Record<string, unknown>): Promise<T> {
	return new Promise((resolve, reject) => {
		const call = request(
			{
				socketPath: join(root, "core.sock"),
				path: "/_clara/domains",
				method: "POST",
				headers: { "content-type": "application/json", "x-clara-proxy-owner": "1" },
			},
			(response) => {
				let body = ""
				response.setEncoding("utf8")
				response.on("data", (chunk: string) => {
					body += chunk
				})
				response.on("error", reject)
				response.on("end", () => {
					try {
						const { value: reply } = JSON.parse(body) as { value: { result: T; error?: string } }
						if (reply.error || response.statusCode !== 200) reject(new Error(reply.error ?? body))
						else resolve(reply.result)
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)))
					}
				})
			},
		)
		call.on("error", reject)
		call.end(JSON.stringify({ user: "user-1", ...fields }))
	})
}

it.each([false, true])(
	"does not repeat an accepted shell action after Node replacement, then healthy work=%s",
	async (healthyWork) => {
		const home = mkdtempSync(join(tmpdir(), "clara-execution-process-"))
		const root = join(home, ".clara")
		const counter = join(home, "accepted")
		let first: Awaited<ReturnType<typeof provider>> | undefined
		let replacement: Awaited<ReturnType<typeof provider>> | undefined
		let host = ""
		const native = <T>(command: string, fields: Record<string, unknown> = {}) =>
			query<T>(root, {
				domain: "execution-host",
				command,
				executionHost: host,
				facts: { workflows: [] },
				...fields,
			})
		let opened = false
		try {
			await import("$lib/server/core/domain-client")
			await openTestCoreRoot(root)
			opened = true
			first = await provider(home)
			host = first.host
			// The existing disposable owner accepts only temporary callback sockets.
			await enableTestCoreEffects(root, first.socket)
			await native("start")
			const original = await native<ToolJob>("enqueue", {
				input: {
					name: "run_shell",
					args: { command: `printf x >> '${counter}'; sleep 2; printf accepted` },
					callId: "accepted-shell",
					owner: { userId: "user-1", runId: "original-run", profile: "playbooks", workspace: home },
					resources: [],
					dependencies: [],
				},
			})
			await vi.waitFor(() => expect(existsSync(counter), first?.diagnostic()).toBe(true), { timeout: 5000 })
			expect(readFileSync(counter, "utf8")).toBe("x")
			await kill(first.child)
			rmSync(first.socket, { force: true })
			replacement = await provider(home)
			expect(replacement.host).not.toBe(first.host)
			host = replacement.host
			const outcome = native<ToolJob>("wait", { id: original.id })
			await native("start")
			const recovered = await outcome
			expect(recovered.status).toBe("unknown")
			expect(recovered.result?.ok).toBe(false)
			expect(recovered.result?.text).toMatch(/unknown|interrupted|inspect/i)
			if (healthyWork) {
				const path = join(home, "healthy.txt")
				const healthy = await native<ToolJob>("dispatch", {
					input: {
						name: "write_file",
						args: { path, content: "Healthy unrelated work" },
						callId: "healthy",
						owner: { userId: "user-1", runId: "healthy-run", profile: "playbooks", workspace: home },
						resources: [],
						dependencies: [],
					},
				})
				expect(healthy.status).toBe("succeeded")
				expect(readFileSync(path, "utf8")).toBe("Healthy unrelated work")
			}
			expect(readFileSync(counter, "utf8")).toBe("x")
		} finally {
			try {
				if (replacement?.child.exitCode === null) await native("stop")
			} finally {
				await kill(first?.child)
				await kill(replacement?.child)
				if (opened) forgetTestCoreRoot(root)
				rmSync(dirname(root), { recursive: true, force: true })
			}
		}
	},
	30000,
)
