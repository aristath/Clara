import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { MessageChannel, Worker } from "node:worker_threads"
import { afterEach, expect, it, vi } from "vitest"
import { createGoQuery } from "../core/go-engine"
import type { TodoItem } from "./types"

const roots: string[] = []
function temporary() {
	const root = mkdtempSync(join(tmpdir(), "todo-transport-"))
	roots.push(root)
	return root
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it("shares one store between async mutations and synchronous reads, preserving concurrent edits", async () => {
	const directory = temporary()
	const client = createGoQuery(
		() => resolve(".bin/test-todos"),
		() => resolve("scripts/go-store-worker.mjs"),
	)
	const scope = { domain: "todos", directory, calendarConfig: resolve("data/calendar.json") }
	const created = await client.async<TodoItem>({
		...scope,
		op: "create",
		input: { title: "Task", dueAt: "2026-11-06" },
	})
	await Promise.all([
		client.async({ ...scope, op: "update", id: created.id, patch: { title: "Edited" } }),
		client.async({ ...scope, op: "update", id: created.id, patch: { description: "Retained" } }),
	])
	expect(client({ ...scope, op: "get", id: created.id })).toMatchObject({ title: "Edited", description: "Retained" })
	await expect(
		client.async({ ...scope, op: "update", id: created.id, patch: { priority: "invalid" } }),
	).rejects.toThrow("priority")
	expect(client({ ...scope, op: "get", id: created.id })).toMatchObject({ priority: "normal", title: "Edited" })
})

it("rejects missing async transports and executables and recovers on the next request", async () => {
	const root = temporary(),
		script = join(root, "scripts/go-store-worker.mjs"),
		executable = join(root, ".bin/test-todos")
	const client = createGoQuery(
		() => executable,
		() => script,
	)
	await expect(client.async({})).rejects.toThrow(/Cannot find module/)
	mkdirSync(join(root, "scripts"))
	copyFileSync(resolve("scripts/go-store-worker.mjs"), script)
	await expect(client.async({})).rejects.toThrow(/ENOENT/)
	mkdirSync(join(root, ".bin"))
	symlinkSync(resolve(".bin/test-todos"), executable)
	expect(await client.async({ domain: "todos", op: "query", directory: join(root, "data") })).toEqual([])
})

it.each(["process.exit(7)", 'throw new Error("I/O worker crashed")'])(
	"rejects async requests when %s and wakes a concurrent synchronous caller",
	(fault) => {
		const root = temporary(),
			script = join(root, "worker.mjs")
		writeFileSync(
			script,
			`import {workerData} from "node:worker_threads";workerData.port.on("message",()=>{${fault}})`,
		)
		const source = `
import {createGoQuery} from ${JSON.stringify(pathToFileURL(resolve("src/lib/server/core/go-engine.ts")).href)}
const client=createGoQuery(()=>${JSON.stringify(resolve(".bin/test-todos"))},()=>${JSON.stringify(script)})
const settled=Promise.allSettled([client.async({}),client.async({})])
try {client({});throw new Error("Worker failure was ignored")}catch(error){console.log(error.message)}
console.log((await settled).map(result=>result.status).join(","))
`
		const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
			encoding: "utf8",
			timeout: 10000,
		})
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout).toMatch(/(?:exited \(7\)|I\/O worker crashed)\nrejected,rejected\n/)
	},
)

it("ignores a delayed wake-up from the previous synchronous request", () => {
	const root = temporary(),
		script = join(root, "delayed-notify.mjs")
	writeFileSync(
		script,
		`import {workerData} from "node:worker_threads"
let sequence=0
workerData.port.on("message",request=>{
 const id=++sequence
 const reply=()=>{
  workerData.port.postMessage({output:JSON.stringify({value:id})})
  Atomics.store(request.signal,0,1)
 }
 if(id===1){reply();setTimeout(()=>Atomics.notify(request.signal,0),100)}
 else setTimeout(()=>{reply();Atomics.notify(request.signal,0)},1000)
})`,
	)
	const source = `
import {createGoQuery} from ${JSON.stringify(pathToFileURL(resolve("src/lib/server/core/go-engine.ts")).href)}
const client=createGoQuery(()=>"unused",()=>${JSON.stringify(script)})
const wait=Atomics.wait
let first=true
// Reproduce entering the first wait after the response flag is set, before notify.
Atomics.wait=(state,index,value,...options)=>{
 if(first){first=false;while(Atomics.load(state,index)===value){};return "not-equal"}
 return wait(state,index,value,...options)
}
console.log(JSON.stringify([client({}),client({})]))
`
	const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
		encoding: "utf8",
		timeout: 10000,
	})
	expect(result.error).toBeUndefined()
	expect(result.status, result.stderr).toBe(0)
	expect(result.stdout.trim()).toBe("[1,2]")
})

it("forwards complete stderr while retaining only recent diagnostics for failed requests", async () => {
	const root = temporary(),
		executable = join(root, "noisy-engine.mjs")
	const output = "old diagnostic\n" + "x".repeat(2 * 1024 * 1024) + "\nlatest failure 😀\n"
	writeFileSync(
		executable,
		`#!${process.execPath}
import {createInterface} from "node:readline"
createInterface({input:process.stdin}).on("line",line=>{
 if(JSON.parse(line).request.op==="log")process.stderr.write(${JSON.stringify(output)})
 else process.exit(7)
})
`,
		{ mode: 0o700 },
	)
	const { port1, port2 } = new MessageChannel()
	const { port1: reply, port2: workerReply } = new MessageChannel()
	const worker = new Worker(resolve("scripts/go-store-worker.mjs"), {
		workerData: { port: port2, executable },
		transferList: [port2],
		stderr: true,
		execArgv: [],
	})
	const chunks: Buffer[] = []
	worker.stderr.on("data", (chunk: Buffer) => chunks.push(chunk))
	try {
		const signal = new Int32Array(new SharedArrayBuffer(4))
		const options = { signal: AbortSignal.timeout(5000) }
		const responses = Promise.all([once(port1, "message", options), once(reply, "message", options)])
		port1.postMessage({ input: '{"op":"log"}', signal })
		await vi.waitFor(() => expect(Buffer.concat(chunks).toString()).toBe(output), { timeout: 5000 })
		port1.postMessage({ input: '{"op":"exit"}', reply: workerReply }, [workerReply])
		const [[synchronous], [asynchronous]] = (await responses) as [[{ error: string }], [{ error: string }]]
		expect(synchronous).toEqual(asynchronous)
		expect(synchronous.error.length).toBeLessThanOrEqual(1024 * 1024)
		expect(synchronous.error.endsWith("latest failure 😀")).toBe(true)
		expect(synchronous.error).not.toContain("old diagnostic")
		await vi.waitFor(() => expect(Atomics.load(signal, 0)).toBe(1))
	} finally {
		port1.close()
		reply.close()
		workerReply.close()
		await worker.terminate()
	}
})

it("keeps timers and synchronous reads responsive during a slow native recurrence", async () => {
	const directory = temporary()
	const source = `
import {createGoQuery} from ${JSON.stringify(pathToFileURL(resolve("src/lib/server/core/go-engine.ts")).href)}
const query=createGoQuery(()=>${JSON.stringify(resolve(".bin/test-todos"))},()=>${JSON.stringify(resolve("scripts/go-store-worker.mjs"))})
const scope={domain:"todos",directory:${JSON.stringify(directory)},calendarConfig:${JSON.stringify(resolve("data/calendar.json"))}}
await query.async({...scope,op:"create",input:{title:"Slow",dueAt:"2026-01-01 09:00",recurrence:{frequency:"secondly",bySetPosition:[2]}}})
query.async({...scope,op:"update",id:1,patch:{done:true}}).catch(()=>{})
setTimeout(()=>{
 console.log("heartbeat fired")
 console.log("task done:",query({...scope,op:"get",id:1}).done)
},50)
`
	const child = spawn(process.execPath, ["--input-type=module", "--eval", source], {
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	})
	let output = "",
		diagnostic = ""
	try {
		await new Promise<void>((resolveTest, reject) => {
			const timeout = setTimeout(
				() => reject(new Error(`Native date work blocked Core: ${output} ${diagnostic}`)),
				5000,
			)
			child.stdout.on("data", (chunk) => {
				output += String(chunk)
				if (output.includes("task done: false")) {
					clearTimeout(timeout)
					resolveTest()
				}
			})
			child.stderr.on("data", (chunk) => {
				diagnostic += String(chunk)
			})
			child.on("error", (error) => {
				clearTimeout(timeout)
				reject(error)
			})
			child.on("exit", (code) => {
				clearTimeout(timeout)
				if (!output.includes("task done: false"))
					reject(new Error(`Native check exited (${code}): ${diagnostic}`))
			})
		})
		expect(output).toContain("heartbeat fired")
	} finally {
		if (child.pid) process.kill(-child.pid, "SIGTERM")
		await new Promise<void>((resolveExit) => {
			if (child.exitCode !== null || child.signalCode !== null) resolveExit()
			else child.once("exit", () => resolveExit())
		})
	}
})
