import { afterAll, expect, it, vi } from "vitest"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const location = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/app-root.ts", () => ({ appRoot: () => location.root }))
import { conversationQuery } from "./conversation-engine"

location.root = mkdtempSync(join(tmpdir(), "clara-conversations-startup-"))
afterAll(() => rmSync(location.root, { recursive: true, force: true }))

it("reports missing transport and executable files, then recovers on the next request", () => {
	expect(() => conversationQuery({ op: "blocks", text: "" })).toThrow(/Cannot find module/)
	mkdirSync(join(location.root, "scripts"))
	copyFileSync(resolve("scripts/go-engine-worker.mjs"), join(location.root, "scripts", "go-engine-worker.mjs"))
	expect(() => conversationQuery({ op: "blocks", text: "" })).toThrow(/ENOENT/)
	mkdirSync(join(location.root, ".bin"))
	symlinkSync(resolve(".bin/conversations"), join(location.root, ".bin", "conversations"))
	expect(conversationQuery({ op: "search-has-words", query: "hello" })).toBe(true)
})

it.each(["process.exit(7)", 'throw new Error("I/O worker crashed")'])(
	"wakes the caller after %s and starts a fresh worker on the next request",
	(fault) => {
		const root = mkdtempSync(join(tmpdir(), "clara-conversations-failure-"))
		try {
			mkdirSync(join(root, "scripts"))
			mkdirSync(join(root, ".bin"))
			symlinkSync(resolve(".bin/conversations"), join(root, ".bin", "conversations"))
			const script = join(root, "scripts", "go-engine-worker.mjs")
			writeFileSync(
				script,
				`import {workerData} from "node:worker_threads";workerData.port.on("message",()=>{${fault}})`,
			)
			const moduleURL = pathToFileURL(resolve("src/lib/server/chat/conversation-engine.ts")).href
			const source = `
import {registerHooks} from "node:module"
import {copyFileSync} from "node:fs"
registerHooks({resolve(specifier,context,next){
 if(context.parentURL===${JSON.stringify(moduleURL)}&&specifier.endsWith("core/app-root.ts"))return {url:"data:text/javascript,"+encodeURIComponent(${JSON.stringify(`export const appRoot=()=>${JSON.stringify(root)}`)}),shortCircuit:true}
 return next(specifier,context)
}})
const {conversationQuery}=await import(${JSON.stringify(moduleURL)})
try {conversationQuery({op:"search-has-words",query:"hello"});throw new Error("Worker failure was ignored")}catch(error){console.log(error.message)}
copyFileSync(${JSON.stringify(resolve("scripts/go-engine-worker.mjs"))},${JSON.stringify(script)})
console.log(conversationQuery({op:"search-has-words",query:"hello"}))
`
			const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
				encoding: "utf8",
				timeout: 10000,
			})
			expect(result.error).toBeUndefined()
			expect(result.status, result.stderr).toBe(0)
			expect(result.stdout).toMatch(/(?:exited \(7\)|I\/O worker crashed)\ntrue\n/)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
)

it("recovers published partial output after the owning Node process is killed", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-chat-core-restart-"))
	try {
		const imports = `
const {FileChatStore}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/file-store.ts")).href)})
const {conversationStateQuery}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/state-engine.ts")).href)})
const {recoverFileChats}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/recovery.ts")).href)})
const files=new FileChatStore(${JSON.stringify(root)},"cold-core",false)
`
		const started = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				imports +
					`
files.create({format:2,id:"chat",name:"Cold restart",name_source:"manual",created_at:10000,updated_at:10000,agent_id:null,archived_at:null,meta:{}})
const identity={directory:files.directory,sessionId:"chat",runId:"accepted-run",now:10000}
const run=conversationStateQuery("chatRun",{...identity,command:"create"})
conversationStateQuery("chatRun",{...identity,command:"flush",messageId:run.messageId,messageCreatedAt:run.createdAt,rootMessageId:run.messageId,contentHash:run.contentHash,events:[{type:"text",text:"Published before Core stopped"},{type:"tool_result",id:"accepted",name:"fixture",result:"Accepted once"}]})
process.kill(process.pid,"SIGKILL")
`,
			],
			{ encoding: "utf8", timeout: 10000 },
		)
		expect(started.error).toBeUndefined()
		expect(started.signal, started.stderr).toBe("SIGKILL")
		const recovered = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				imports +
					`
recoverFileChats(files,20000)
const chat=files.read("chat")
const {readFileSync}=await import("node:fs")
const saved=readFileSync(files.path("chat"),"utf8")
recoverFileChats(files,21000)
if(readFileSync(files.path("chat"),"utf8")!==saved)throw new Error("Recovery repeated a publication")
console.log(JSON.stringify(chat))
`,
			],
			{ encoding: "utf8", timeout: 10000 },
		)
		expect(recovered.error).toBeUndefined()
		expect(recovered.status, recovered.stderr).toBe(0)
		const chat = JSON.parse(recovered.stdout) as import("./markdown").MarkdownChat
		expect(chat.messages).toHaveLength(1)
		expect(chat.messages[0]).toMatchObject({
			state: "final",
			content: {
				parts: [
					{ type: "text", text: "Published before Core stopped" },
					{ type: "tool_result", id: "accepted", result: "Accepted once" },
				],
			},
		})
		expect(chat.state?.runs?.["accepted-run"]).toMatchObject({ status: "interrupted" })
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
