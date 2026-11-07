import { expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { conversationProcessSource, runConversationProcess } from "../../../server/test-conversation-process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const moduleURL = (path: string) => pathToFileURL(resolve(path)).href

async function runtime(root: string, dropReply: boolean | "before" = false) {
	const prelude = await conversationProcessSource(root)

	return (
		prelude +
		`
import assert from "node:assert/strict"
import {existsSync,readFileSync,writeFileSync,rmSync} from "node:fs"
const faultPhase=${JSON.stringify(dropReply === "before" ? "before" : "after")}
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
	)
}

it("retries the same intent after actual worker loss before publication", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-results-before-loss-"))
	try {
		const source =
			(await runtime(root, "before")) +
			`
const job=initialize()
const control=${JSON.stringify(join(root, "fault.json"))},marker=${JSON.stringify(join(root, "published.json"))}
function interrupted(command,fields={}){
 rmSync(marker,{force:true})
 const before=readFileSync(files.path("chat"),"utf8")
 writeFileSync(control,JSON.stringify({command,phase:faultPhase}))
 const value=query(command,fields)
 assert.equal(JSON.parse(readFileSync(marker,"utf8")).text,before,"Fault must precede publication")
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
		const result = await runConversationProcess(root, source)
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim()).toBe("original-intent;exact-result;acknowledged-manifest;accepted-once")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("reconciles actual worker loss after result/checkpoint publication and before Core receives the reply", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-results-worker-loss-"))
	try {
		const source =
			(await runtime(root, true)) +
			`
const job=initialize()
const control=${JSON.stringify(join(root, "fault.json"))},marker=${JSON.stringify(join(root, "published.json"))}
function interrupted(command,fields={},owner=jobs){
 rmSync(marker,{force:true})
 writeFileSync(control,JSON.stringify({command,phase:faultPhase,before:readFileSync(files.path("chat"),"utf8")}))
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
const pending=[{role:"system",content:page,name:"original-metadata"},{role:"user",content:"Newer input"},{role:"system",content:query("checkpoint-message",{id:laterCheckpoint,budget:4000})}]
const collapsed=interrupted("checkpoint-collapse",{messages:pending,budget:4000})
assert.deepEqual(collapsed.indexes,[0,2])
assert.equal(collapsed.publish,true)
assert.equal(collapsed.message.name,"original-metadata")
const combined=collapsed.message.content.split("\\n",1)[0].slice("Runtime tool checkpoint ".length)
assert.equal(query("checkpoint-combine",{ids:[checkpoint,laterCheckpoint]}),combined)
assert.equal(query("checkpoint-page",{id:combined}).total,2)
const afterCollapse=readFileSync(files.path("chat"),"utf8")
assert.deepEqual(query("checkpoint-collapse",{messages:pending,budget:4000}),collapsed)
assert.equal(readFileSync(files.path("chat"),"utf8"),afterCollapse,"Repeated collapse changed the accepted manifest")
const failed=jobs.create({...input,callId:"accepted-failure"})
jobs.finish(failed.id,"failed",{ok:false,text:"Accepted failure survives Core loss"})
const failureIds=jobs.failures("chat").map(event=>event.id)
assert.equal(failureIds.length,1)
const failure=query("failure-context",{runId:"before-claim",ids:[]})
assert.deepEqual(failure.ids,[])
const claimed=interrupted("failure-context",{runId:"resuming",ids:failureIds})
assert.deepEqual(claimed.ids,failureIds)
assert.ok(claimed.messages[0].content.includes("Accepted failure survives Core loss"))
assert.deepEqual(query("failure-context",{runId:"resuming",ids:failureIds,recovering:true}),claimed)
assert.deepEqual(query("failure-context",{runId:"other-consumer",ids:failureIds}).ids,[])
jobs.ackFailures(failureIds,"resuming")
assert.deepEqual(query("failure-context",{runId:"resuming",ids:failureIds,recovering:true}).ids,[])
assert.equal(jobs.getResult(failed.id).text,"Accepted failure survives Core loss")
query("checkpoint-create",{ids:[]})
interrupted("checkpoint-prune")
files.update("chat",chat=>{chat.metadata.archived_at=1000})
const now=1800000000000
const targets=query("retention-plan",{now})
assert.equal(targets.length,2)
assert.equal(interrupted("retention-apply",{now,targets}),2)
assert.equal(jobs.getResult(job.id).text,"Accepted exactly once")
assert.equal(jobs.create(input).id,job.id)
assert.equal(jobs.listMetadata().length,3)
`
		const result = await runConversationProcess(root, source)
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout.trim().split("\n")).toEqual([
			"materialize",
			"materialize",
			"checkpoint-create",
			"checkpoint-ack",
			"checkpoint-page",
			"checkpoint-collapse",
			"failure-context",
			"checkpoint-prune",
			"retention-apply",
		])
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("recovers exact results and acknowledged manifests after the owning Core process is killed", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-results-core-loss-"))
	try {
		const imports = await runtime(root)
		const started = await runConversationProcess(
			root,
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
		)
		expect(started.signal, started.stderr).toBe("SIGKILL")
		const recovered = await runConversationProcess(
			root,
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
		)
		expect(recovered.status, recovered.stderr).toBe(0)
		expect(recovered.stdout.trim()).toBe("exact-result;acknowledged-manifest;accepted-once;unchanged-canonical")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
