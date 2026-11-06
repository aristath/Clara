import { expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { conversationProcessSource, runConversationProcess } from "../../../server/test-conversation-process"

it("recovers published partial output after the owning Node process is killed", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-chat-core-restart-"))
	try {
		const imports =
			(await conversationProcessSource(root)) +
			`
const {FileChatStore}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/file-store.ts")).href)})
const {conversationStateQuery}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/state-engine.ts")).href)})
const {recoverFileChats}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/recovery.ts")).href)})
const files=new FileChatStore(${JSON.stringify(root)},"cold-core",false)
`
		const started = await runConversationProcess(
			root,
			imports +
				`
files.create({format:2,id:"chat",name:"Cold restart",name_source:"manual",created_at:10000,updated_at:10000,agent_id:null,archived_at:null,meta:{}})
const identity={directory:files.directory,sessionId:"chat",runId:"accepted-run",now:10000}
const run=conversationStateQuery("chatRun",{...identity,command:"create"})
conversationStateQuery("chatRun",{...identity,command:"flush",messageId:run.messageId,messageCreatedAt:run.createdAt,rootMessageId:run.messageId,contentHash:run.contentHash,events:[{type:"text",text:"Published before Core stopped"},{type:"tool_result",id:"accepted",name:"fixture",result:"Accepted once"}]})
process.kill(process.pid,"SIGKILL")
`,
		)
		expect(started.signal, started.stderr).toBe("SIGKILL")
		const recovered = await runConversationProcess(
			root,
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
		)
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

it("reconciles conversation mutations after the real native process dies before its reply reaches Core", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-mutation-worker-loss-"))
	try {
		const prelude = await conversationProcessSource(root)
		const source =
			prelude +
			`
import {existsSync,readFileSync,writeFileSync,rmSync} from "node:fs"
const {FileChatStore}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/file-store.ts")).href)})
const {mutateConversation}=await import(${JSON.stringify(pathToFileURL(resolve("src/lib/server/chat/mutation-engine.ts")).href)})
const files=new FileChatStore(${JSON.stringify(join(root, "chats"))},"native-loss",false)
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
 rmSync(${JSON.stringify(join(root, "published.json"))},{force:true})
 writeFileSync(${JSON.stringify(join(root, "fault.json"))},JSON.stringify({action:"mutation",command}))
 const targets=command==="repair-titles"?mutateConversation(files,"title-repairs"):undefined
 const value=mutateConversation(files,command,{sessionId:"chat",now:12000,...fields,...(targets?{targets}:{})})
 const saved=JSON.parse(readFileSync(${JSON.stringify(join(root, "published.json"))},"utf8"))
 if(JSON.parse(saved.output).error)throw new Error(saved.output)
 if((existsSync(files.path("chat"))?readFileSync(files.path("chat"),"utf8"):null)!==saved.text)throw new Error(command+" replay repeated or changed its publication")
 if(command==="append"&&(value.id!==1||files.messages("chat").length!==1))throw new Error("Append identity was duplicated")
 if(command==="title-generated"&&value!=="A specific title")throw new Error("Generated title result was lost")
 if(command==="delete"&&files.read("chat")!==null)throw new Error("Deleted conversation was restored")
 console.log(command)
}
`
		const result = await runConversationProcess(root, source)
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
	async (command) => {
		const root = mkdtempSync(join(tmpdir(), "clara-mutation-core-loss-"))
		try {
			const imports =
				(await conversationProcessSource(root)) +
				`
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
			const started = await runConversationProcess(
				root,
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
			)
			expect(started.signal, started.stderr).toBe("SIGKILL")
			const recovered = await runConversationProcess(
				root,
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
			)
			expect(recovered.status, recovered.stderr).toBe(0)
			expect(recovered.stdout.trim()).toBe("accepted-once;history-absent;cancellation-finished")
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
)
