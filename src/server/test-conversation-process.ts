import { afterEach } from "vitest"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { forgetTestCoreRoot, openTestCoreRoot, restartTestCoreOwner, testCoreOwnerPID } from "./test-core-owner"

const roots = new Set<string>()
afterEach(() => {
	for (const root of roots) forgetTestCoreRoot(root)
	roots.clear()
})

const moduleURL = (path: string) => pathToFileURL(resolve(path)).href

/** Child execution hosts use the actual Core client against disposable storage. */
export async function conversationProcessSource(root: string): Promise<string> {
	await import("../lib/server/core/domain-client")
	const home = join(root, "home")
	await openTestCoreRoot(join(home, ".clara"))
	roots.add(join(home, ".clara"))
	mkdirSync(join(root, "scripts"), { recursive: true })
	writeFileSync(join(root, "owner.pid"), String(testCoreOwnerPID()))
	const workerPath = join(root, "scripts", "core-owner-client.mjs")
	const source = readFileSync(resolve("scripts/core-owner-client.mjs"), "utf8")
	for (const anchor of [
		'port.on("message", (request) => {',
		"finish({ output })",
		"if (task.completed) return",
		"client.end(request.input)",
	])
		if (!source.includes(anchor)) throw new Error(`Core process fixture injection point changed: ${anchor}`)
	const worker = source
		.replace(
			'port.on("message", (request) => {',
			`port.on("message", (request) => {
let withheld = false
const faultRequest = JSON.parse(request.input)
const faultInput = faultRequest.domain === "live-runs" && faultRequest.request?.command === "inspection"
 ? {...faultRequest.request.query,action:"inspect"} : faultRequest.request
const frame = faultInput?.method === "toolContext" ? faultInput.args[0] : faultInput
const control = ${JSON.stringify(join(root, "fault.json"))}
const fault = existsSync(control) ? JSON.parse(readFileSync(control, "utf8")) : null
const matches = fault && frame && (frame.command ?? frame.method) === fault.command && (!fault.action || (faultInput.action ?? faultInput.op) === fault.action) && (!fault.operation || frame.operation === fault.operation)
function interrupt(output) {
 withheld = true
 const active = fault.path ?? ${JSON.stringify(join(root, "chats/chat.md"))}, archived = ${JSON.stringify(join(root, "chats/archived/chat.md"))}
 const text = existsSync(active) ? readFileSync(active,"utf8") : existsSync(archived) ? readFileSync(archived,"utf8") : null
 const token = crypto.randomUUID(), pid = Number(readFileSync(${JSON.stringify(join(root, "owner.pid"))},"utf8"))
 process.kill(pid,"SIGKILL")
 writeFileSync(${JSON.stringify(join(root, "published.json"))},JSON.stringify({output,text,published:text!==fault.before,stage:fault.phase??"after",pid}))
 writeFileSync(${JSON.stringify(join(root, "owner-loss.json"))},JSON.stringify({token}))
 const timer=setInterval(()=>{
  const ready=${JSON.stringify(join(root, "owner-ready.json"))}
  let matched=false
  try {matched=JSON.parse(readFileSync(ready,"utf8")).token===token}catch{}
  if(matched){
   clearInterval(timer);withheld=false;finish({error:"Native owner killed before acknowledgement",fatal:false})
  }
 },10)
}
`,
		)
		.replace(
			"finish({ output })",
			`if(matches && fault.phase !== "before" && fault.phase !== "delay" && !existsSync(${JSON.stringify(join(root, "published.json"))}) && !reply.value?.error && !reply.value?.value?.error && !reply.value?.value?.restore) interrupt(output)
else finish({output})`,
		)
		.replace("if (task.completed) return", "if (task.completed || withheld) return")
		.replace(
			"client.end(request.input)",
			`if(matches && fault.phase === "before" && !existsSync(${JSON.stringify(join(root, "published.json"))})) {interrupt();client.destroy()} else if(matches && fault.phase === "delay") setTimeout(()=>client.end(request.input),50); else client.end(request.input)`,
		)
	writeFileSync(workerPath, 'import {existsSync,readFileSync,writeFileSync} from "node:fs"\n' + worker)
	const bridge = `export * from ${JSON.stringify(moduleURL("src/lib/server/core/go-engine.ts"))};import {createGoQuery as original} from ${JSON.stringify(moduleURL("src/lib/server/core/go-engine.ts"))};export const createGoQuery=(executable)=>original(executable,()=>${JSON.stringify(workerPath)})`
	return `
import os from "node:os"
import {syncBuiltinESMExports,registerHooks} from "node:module"
os.homedir=()=>${JSON.stringify(home)};syncBuiltinESMExports()
registerHooks({resolve(specifier,context,next){
 if(context.parentURL===${JSON.stringify(moduleURL("src/lib/server/core/domain-client.ts"))}&&specifier==="./go-engine.ts")return {url:"data:text/javascript,"+encodeURIComponent(${JSON.stringify(bridge)}),shortCircuit:true}
 return next(specifier,context)
}})
const {registerExecutionHost}=await import(${JSON.stringify(moduleURL("src/lib/server/core/domain-client.ts"))})
registerExecutionHost()
`
}

/** Replace the killed Go owner before releasing its lost reply to the child. */
export async function runConversationProcess(root: string, source: string | string[], cwd = process.cwd()) {
	writeFileSync(join(root, "owner.pid"), String(testCoreOwnerPID()))
	const child = spawn(
		process.execPath,
		typeof source === "string" ? ["--input-type=module", "--eval", source] : source,
		{
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 20000,
		},
	)
	let stdout = "",
		stderr = "",
		seen = "",
		recovery: Promise<void> | undefined,
		failure: Error | undefined
	try {
		seen = (JSON.parse(readFileSync(join(root, "owner-loss.json"), "utf8")) as { token: string }).token
	} catch {
		/* This child has not interrupted the owner. */
	}
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString()
	})
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString()
	})
	const timer = setInterval(() => {
		const path = join(root, "owner-loss.json")
		if (recovery || !existsSync(path)) return
		let token: string
		try {
			;({ token } = JSON.parse(readFileSync(path, "utf8")) as { token: string })
		} catch {
			return
		}
		if (token === seen) return
		seen = token
		recovery = restartTestCoreOwner()
			.then(() => {
				writeFileSync(join(root, "owner.pid"), String(testCoreOwnerPID()))
				writeFileSync(join(root, "owner-ready.json"), JSON.stringify({ token }))
			})
			.catch((error: unknown) => {
				failure = error instanceof Error ? error : new Error(String(error))
				child.kill("SIGKILL")
			})
			.finally(() => {
				recovery = undefined
			})
	}, 10)
	try {
		const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(
			(resolve, reject) => {
				child.once("error", reject)
				child.once("close", (status, signal) => resolve({ status, signal }))
			},
		)
		await recovery
		if (failure) throw failure
		return { ...result, stdout, stderr }
	} finally {
		clearInterval(timer)
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
	}
}
