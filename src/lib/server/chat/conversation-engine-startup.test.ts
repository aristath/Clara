import { afterAll, expect, it, vi } from "vitest"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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

it("reconciles conversation mutations after the real native process dies before its reply reaches Core", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-mutation-worker-loss-"))
	try {
		mkdirSync(join(root, "scripts"))
		mkdirSync(join(root, ".bin"))
		symlinkSync(resolve(".bin/conversations"), join(root, ".bin", "conversations"))
		const control = join(root, "fault.json"),
			marker = join(root, "published.json"),
			directory = join(root, "chats")
		// Exercise the actual Go process and existing supervisor. Drop its reply only
		// after publication, kill it, then let Core reconnect with the retained intent.
		const worker = readFileSync(resolve("scripts/go-engine-worker.mjs"), "utf8").replace(
			'finish({ output: chunks.join("") })',
			`const output = chunks.join("")
const request = JSON.parse(pending[0].input)
const fault = existsSync(${JSON.stringify(control)}) ? JSON.parse(readFileSync(${JSON.stringify(control)}, "utf8")) : null
if (request.action === "mutation" && request.command === fault?.command && !existsSync(${JSON.stringify(marker)})) {
 const path = ${JSON.stringify(join(directory, "chat.md"))}
 const archived = ${JSON.stringify(join(directory, "archived", "chat.md"))}
 writeFileSync(${JSON.stringify(marker)}, JSON.stringify({output, text: existsSync(path) ? readFileSync(path, "utf8") : existsSync(archived) ? readFileSync(archived,"utf8") : null}))
 child.kill("SIGKILL")
} else finish({output})`,
		)
		writeFileSync(
			join(root, "scripts/go-engine-worker.mjs"),
			'import {existsSync,readFileSync,writeFileSync} from "node:fs"\n' + worker,
		)
		const moduleURL = pathToFileURL(resolve("src/lib/server/chat/conversation-engine.ts")).href
		const source = `
import {registerHooks} from "node:module"
import {existsSync,readFileSync,writeFileSync,rmSync} from "node:fs"
registerHooks({resolve(specifier,context,next){
 if(context.parentURL===${JSON.stringify(moduleURL)}&&specifier.endsWith("core/app-root.ts"))return {url:"data:text/javascript,"+encodeURIComponent(${JSON.stringify(`export const appRoot=()=>${JSON.stringify(root)}`)}),shortCircuit:true}
 return next(specifier,context)
}})
const {FileChatStore}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/file-store.ts")).href)})
const {mutateConversation}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/mutation-engine.ts")).href)})
const files=new FileChatStore(${JSON.stringify(directory)},"native-loss",false)
const commands=[
 ["create",{name:"",now:10000}],
 ["append",{role:"user",content:"Accepted once",requestId:"stable-append",now:10000}],
 ["repair-titles",{}],
 ["title-generated",{text:"A specific title"}],
 ["session-update",{changes:{name:"Manual rename",archived:true}}],
 ["reaction",{messageId:1,type:"heart"}],
 ["replace",{messages:[{role:"user",content:"Replacement"}],intentId:"stable-replace"}],
 ["clear",{}],
 ["delete",{}]
]
for(const [command,fields] of commands){
 rmSync(${JSON.stringify(marker)},{force:true})
 writeFileSync(${JSON.stringify(control)},JSON.stringify({command}))
 const targets=command==="repair-titles"?mutateConversation(files,"title-repairs"):undefined
 const value=mutateConversation(files,command,{sessionId:"chat",now:12000,...fields,...(targets?{targets}:{})})
 const saved=JSON.parse(readFileSync(${JSON.stringify(marker)},"utf8"))
 if(JSON.parse(saved.output).error)throw new Error(saved.output)
 if((existsSync(files.path("chat"))?readFileSync(files.path("chat"),"utf8"):null)!==saved.text)throw new Error(command+" replay repeated or changed its publication")
 if(command==="append"&&(value.id!==1||files.messages("chat").length!==1))throw new Error("Append identity was duplicated")
 if(command==="title-generated"&&value!=="A specific title")throw new Error("Generated title result was lost")
 if(command==="delete"&&files.read("chat")!==null)throw new Error("Deleted conversation was restored")
 console.log(command)
}
`
		const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
			encoding: "utf8",
			timeout: 20000,
		})
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim().split("\n")).toEqual([
			"create",
			"append",
			"repair-titles",
			"title-generated",
			"session-update",
			"reaction",
			"replace",
			"clear",
			"delete",
		])
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it.each(["clear", "delete"])(
	"keeps accepted outcomes and discarded history after Core dies following %s",
	(command) => {
		const root = mkdtempSync(join(tmpdir(), "clara-mutation-core-loss-"))
		try {
			const imports = `
import {existsSync,readFileSync,writeFileSync} from "node:fs"
const {FileChatStore}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/file-store.ts")).href)})
const {ToolJobStore}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/tools/jobs/store.ts")).href)})
const {conversationStateQuery}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/state-engine.ts")).href)})
const {mutateConversation}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/mutation-engine.ts")).href)})
const {recoverFileChats}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/recovery.ts")).href)})
const files=new FileChatStore(${JSON.stringify(join(root, "chats"))},"cold-core",false)
const jobs=new ToolJobStore(${JSON.stringify(join(root, "actions"))})
const input={name:"fixture",callId:"accepted",args:{accepted:true},owner:{userId:"cold-core",sessionId:"chat",runId:"old-run",workspace:"/fixture"},resources:[],dependencies:[]}
`
			const started = spawnSync(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					imports +
						`
mutateConversation(files,"create",{sessionId:"chat",name:"Discarded chat",now:10000})
files.appendMessage("chat","assistant","Discarded source",{now:10000,requestId:"accepted-message"})
const frame={directory:files.directory,sessionId:"chat",runId:"old-run",now:10000}
const run=conversationStateQuery("chatRun",{...frame,command:"create"})
input.owner.messageId=run.messageId
const job=jobs.create(input)
jobs.finish(job.id,"succeeded",{ok:true,text:"Accepted exactly once",data:{retained:true}})
mutateConversation(files,${JSON.stringify(command)},{sessionId:"chat",now:12000})
writeFileSync(${JSON.stringify(join(root, "receipt.json"))},JSON.stringify({input,id:job.id,run,frame,text:existsSync(files.path("chat"))?readFileSync(files.path("chat"),"utf8"):null}))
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
const receipt=JSON.parse(readFileSync(${JSON.stringify(join(root, "receipt.json"))},"utf8"))
recoverFileChats(files,20000)
if(${JSON.stringify(command)}==="delete") {
 if(jobs.getResult(receipt.id)!==null)throw new Error("Deleted action outcome survived")
 try {jobs.create(receipt.input);throw new Error("Deleted work admitted")}catch(error){if(!error.message.includes("unavailable"))throw error}
} else {
 if(jobs.getResult(receipt.id)?.text!=="Accepted exactly once")throw new Error("Accepted outcome was lost")
 if(jobs.create(receipt.input).id!==receipt.id)throw new Error("Accepted work was admitted twice")
}
const finish=conversationStateQuery("chatRun",{...receipt.frame,command:"finish",status:"cancelled",messageId:receipt.run.messageId,rootMessageId:receipt.run.messageId,messageCreatedAt:receipt.run.createdAt,events:[{type:"text",text:"Late discarded reply"}],now:21000})
if(finish.status!=="cancelled"||finish.published!==false)throw new Error("Removed run could not finish without restoring history")
if(${JSON.stringify(command)}==="delete"?files.read("chat")!==null:files.messages("chat").length!==0)throw new Error("Discarded history was restored")
const saved=existsSync(files.path("chat"))?readFileSync(files.path("chat"),"utf8"):null
if(saved!==receipt.text||saved?.includes("Late discarded reply")||saved?.includes("Discarded source"))throw new Error("Cold recovery changed or restored removed history")
console.log("accepted-once;history-absent;cancellation-finished")
`,
				],
				{ encoding: "utf8", timeout: 10000 },
			)
			expect(recovered.error).toBeUndefined()
			expect(recovered.status, recovered.stderr).toBe(0)
			expect(recovered.stdout.trim()).toBe("accepted-once;history-absent;cancellation-finished")
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
)
