import { expect, it } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const moduleURL = (path: string) => pathToFileURL(resolve(path)).href

function runtime(root: string, dropReply: boolean | "before" = false) {
	mkdirSync(join(root, "scripts"))
	mkdirSync(join(root, ".bin"))
	symlinkSync(resolve(".bin/conversations"), join(root, ".bin/conversations"))
	let worker = readFileSync(resolve("scripts/go-engine-worker.mjs"), "utf8")
	if (dropReply === "before")
		worker =
			'import {existsSync,readFileSync,writeFileSync} from "node:fs"\n' +
			worker.replace(
				'else child.stdin.write(request.input + "\\n")',
				`else {
 const input=JSON.parse(request.input)
 const frame=input.method==="toolContext"?input.args[0]:input.action==="toolResults"?input:null
 const control=${JSON.stringify(join(root, "fault.json"))},marker=${JSON.stringify(join(root, "published.json"))}
 const fault=existsSync(control)?JSON.parse(readFileSync(control,"utf8")):null
 if(frame&&fault&&frame.command===fault.command&&!existsSync(marker)){
  writeFileSync(marker,readFileSync(${JSON.stringify(join(root, "chats/chat.md"))},"utf8"))
  child.kill("SIGKILL")
 }else child.stdin.write(request.input+"\\n")
}`,
			)
	if (dropReply === true)
		worker =
			'import {existsSync,readFileSync,writeFileSync} from "node:fs"\n' +
			worker.replace(
				'finish({ output: chunks.join("") })',
				`
const output=chunks.join("")
const request=JSON.parse(pending[0].input)
const frame=request.method==="toolContext"?request.args[0]:request.action==="toolResults"?request:null
const control=${JSON.stringify(join(root, "fault.json"))},marker=${JSON.stringify(join(root, "published.json"))}
const fault=existsSync(control)?JSON.parse(readFileSync(control,"utf8")):null
const reply=JSON.parse(output)
if(frame&&fault&&frame.command===fault.command&&!existsSync(marker)&&!reply.error&&!reply.value?.error&&!reply.value?.restore){
 const active=${JSON.stringify(join(root, "chats/chat.md"))},archived=${JSON.stringify(join(root, "chats/archived/chat.md"))}
 const text=readFileSync(existsSync(active)?active:archived,"utf8")
 writeFileSync(marker,JSON.stringify({output,text,published:text!==fault.before}))
 child.kill("SIGKILL")
}else finish({output})`,
			)
	writeFileSync(join(root, "scripts/go-engine-worker.mjs"), worker)
	return `
import assert from "node:assert/strict"
import {registerHooks} from "node:module"
import {existsSync,readFileSync,writeFileSync,rmSync} from "node:fs"
registerHooks({resolve(specifier,context,next){
 if(context.parentURL===${JSON.stringify(moduleURL("src/lib/server/chat/conversation-engine.ts"))}&&specifier.endsWith("core/app-root.ts"))return {url:"data:text/javascript,"+encodeURIComponent(${JSON.stringify(`export const appRoot=()=>${JSON.stringify(root)}`)}),shortCircuit:true}
 return next(specifier,context)
}})
const {FileChatStore}=await import(${JSON.stringify(moduleURL("src/lib/server/chat/file-store.ts"))})
const {ToolJobStore}=await import(${JSON.stringify(moduleURL("src/lib/server/tools/jobs/store.ts"))})
const {toolResultQuery}=await import(${JSON.stringify(moduleURL("src/lib/server/chat/tool-results-engine.ts"))})
const directory=${JSON.stringify(join(root, "chats"))}
const files=new FileChatStore(directory,"user-1",false)
const jobs=new ToolJobStore(${JSON.stringify(join(root, "actions"))})
const frame={directory,userId:"user-1",sessionId:"chat",now:1700000000000,offset:0,maximum:16000,budget:12000}
const query=(command,fields={},owner=jobs)=>toolResultQuery(command,{...frame,...fields},owner??undefined)
const input={name:"fixture",callId:"accepted",args:{once:true},owner:{userId:"user-1",sessionId:"chat",messageId:1,runId:"original",workspace:"/fixture"},resources:[],dependencies:[]}
const initialize=()=>{
 files.create({format:2,id:"chat",name:"Process recovery",name_source:"manual",created_at:1000,updated_at:1000,agent_id:null,archived_at:null,meta:{}})
 files.appendMessage("chat","assistant","Accepted action",{requestId:"initial",now:1000})
 const job=jobs.create(input)
 jobs.finish(job.id,"succeeded",{ok:true,text:"Accepted exactly once",data:{receipt:"one"}})
 return job
}
`
}

it("retries the same intent after actual worker loss before publication", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-results-before-loss-"))
	try {
		const source =
			runtime(root, "before") +
			`
const job=initialize()
const control=${JSON.stringify(join(root, "fault.json"))},marker=${JSON.stringify(join(root, "published.json"))}
function interrupted(command,fields={}){
 rmSync(marker,{force:true})
 const before=readFileSync(files.path("chat"),"utf8")
 writeFileSync(control,JSON.stringify({command}))
 const value=query(command,fields)
 assert.equal(readFileSync(marker,"utf8"),before,"Fault must precede publication")
 assert.notEqual(readFileSync(files.path("chat"),"utf8"),before,"Retry did not publish")
 rmSync(control)
 return value
}
const saved=interrupted("materialize",{input:{sessionId:"chat",messageId:1,toolCallId:"original",result:"Exact original"},maxInlineTokens:0})
const checkpoint=interrupted("checkpoint-create",{ids:[job.id]})
interrupted("checkpoint-ack",{contents:[query("checkpoint-message",{id:checkpoint,budget:4000})]})
assert.equal(query("read",{id:saved.record.id}).text,"Exact original")
assert.equal(query("checkpoint-page",{id:checkpoint}).previously_presented,true)
assert.equal(jobs.create(input).id,job.id)
assert.equal(jobs.listMetadata().length,1)
console.log("original-intent;exact-result;acknowledged-manifest;accepted-once")
`
		const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
			encoding: "utf8",
			timeout: 20000,
		})
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim()).toBe("original-intent;exact-result;acknowledged-manifest;accepted-once")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("reconciles actual worker loss after result/checkpoint publication and before Core receives the reply", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-results-worker-loss-"))
	try {
		const source =
			runtime(root, true) +
			`
const job=initialize()
const control=${JSON.stringify(join(root, "fault.json"))},marker=${JSON.stringify(join(root, "published.json"))}
function interrupted(command,fields={},owner=jobs){
 rmSync(marker,{force:true})
 writeFileSync(control,JSON.stringify({command,before:readFileSync(files.path("chat"),"utf8")}))
 const value=query(command,fields,owner)
 const saved=JSON.parse(readFileSync(marker,"utf8"))
 assert.equal(saved.published,true,"Fault must follow an actual publication")
 assert.equal(readFileSync(files.path("chat"),"utf8"),saved.text,"Recovery repeated a publication")
 rmSync(control)
 console.log(command)
 return value
}
const first=interrupted("materialize",{input:{sessionId:"chat",messageId:1,toolCallId:"state",result:"State result α😀"},maxInlineTokens:0},null)
const second=interrupted("materialize",{input:{sessionId:"chat",messageId:1,toolCallId:"job",result:"Job result α😀"},maxInlineTokens:0})
assert.notEqual(first.record.id,second.record.id)
const checkpoint=interrupted("checkpoint-create",{ids:[job.id]})
const page=query("checkpoint-message",{id:checkpoint,budget:4000})
interrupted("checkpoint-ack",{contents:[page]})
files.appendMessage("chat","assistant",{version:2,parts:[{type:"tool_result",id:checkpoint,name:"runtime_checkpoint",result:page}]},{requestId:"manifest",now:2000})
files.update("chat",chat=>delete chat.state.checkpoints[checkpoint])
assert.equal(interrupted("checkpoint-page",{id:checkpoint}).total,1)
const laterInput={...input,callId:"later"}
const later=jobs.create(laterInput);jobs.finish(later.id,"succeeded",{ok:true,text:"Second accepted result"})
const laterCheckpoint=query("checkpoint-create",{ids:[later.id]})
const combined=interrupted("checkpoint-combine",{ids:[checkpoint,laterCheckpoint]})
assert.equal(query("checkpoint-page",{id:combined}).total,2)
query("checkpoint-create",{ids:[]})
interrupted("checkpoint-prune")
files.update("chat",chat=>{chat.metadata.archived_at=1000})
const now=1800000000000
const targets=query("retention-plan",{now})
assert.equal(targets.length,2)
assert.equal(interrupted("retention-apply",{now,targets}),2)
assert.equal(jobs.getResult(job.id).text,"Accepted exactly once")
assert.equal(jobs.create(input).id,job.id)
assert.equal(jobs.listMetadata().length,2)
`
		const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
			encoding: "utf8",
			timeout: 20000,
		})
		expect(result.error).toBeUndefined()
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim().split("\n")).toEqual([
			"materialize",
			"materialize",
			"checkpoint-create",
			"checkpoint-ack",
			"checkpoint-page",
			"checkpoint-combine",
			"checkpoint-prune",
			"retention-apply",
		])
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("recovers exact results and acknowledged manifests after the owning Core process is killed", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-results-core-loss-"))
	try {
		const imports = runtime(root)
		const started = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"--eval",
				imports +
					`
const job=initialize()
const checkpoint=query("checkpoint-create",{ids:[job.id]})
query("checkpoint-ack",{contents:[query("checkpoint-message",{id:checkpoint,budget:4000})]})
const content="Exact original α😀\\n".repeat(50)
const stored=query("materialize",{input:{sessionId:"chat",messageId:1,toolCallId:"original",result:content},maxInlineTokens:0})
writeFileSync(${JSON.stringify(join(root, "receipt.json"))},JSON.stringify({jobId:job.id,checkpoint,resultId:stored.record.id,content,saved:readFileSync(files.path("chat"),"utf8")}))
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
const {recoverFileChats}=await import(${JSON.stringify(moduleURL("src/lib/server/chat/recovery.ts"))})
recoverFileChats(files,1700000010000)
assert.equal(query("read",{id:receipt.resultId}).text,receipt.content)
assert.equal(query("checkpoint-page",{id:receipt.checkpoint}).previously_presented,true)
assert.deepEqual(query("reuse",{ids:[receipt.jobId],name:input.name,args:input.args}),{ok:true,text:"Accepted exactly once",data:{receipt:"one"}})
assert.equal(jobs.create(input).id,receipt.jobId)
assert.equal(jobs.listMetadata().length,1)
assert.equal(readFileSync(files.path("chat"),"utf8"),receipt.saved)
console.log("exact-result;acknowledged-manifest;accepted-once;unchanged-canonical")
`,
			],
			{ encoding: "utf8", timeout: 10000 },
		)
		expect(recovered.error).toBeUndefined()
		expect(recovered.status, recovered.stderr).toBe(0)
		expect(recovered.stdout.trim()).toBe("exact-result;acknowledged-manifest;accepted-once;unchanged-canonical")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
