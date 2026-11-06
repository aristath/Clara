import { expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { conversationProcessSource, runConversationProcess } from "../../../server/test-conversation-process"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const url = (path: string) => pathToFileURL(resolve(path)).href

async function runtime(root: string) {
	const prelude = await conversationProcessSource(root)
	const control = JSON.stringify(join(root, "fault.json")),
		marker = JSON.stringify(join(root, "published.json"))

	return (
		prelude +
		`
import assert from "node:assert/strict"
import {readFileSync,writeFileSync,rmSync} from "node:fs"
const {chatStore}=await import(${JSON.stringify(url("src/lib/server/chat/file-store.ts"))})
const {conversationQuery}=await import(${JSON.stringify(url("src/lib/server/chat/conversation-engine.ts"))})
const {prepareReactionReview,acknowledgeReactionReview}=await import(${JSON.stringify(url("src/lib/server/soul/reactions.ts"))})
const {runWithUserContext}=await import(${JSON.stringify(url("src/lib/server/core/users.ts"))})
const {normalizeContent}=await import(${JSON.stringify(url("packages/clara-shared/src/index.ts"))})
const control=${control},marker=${marker},retained=${JSON.stringify(join(root, "retained-review.json"))}
await runWithUserContext("process-review",async()=>{
 const files=chatStore()
 const initialize=()=>{
 files.create({format:2,id:"chat",name:"Process review",name_source:"manual",created_at:1000,updated_at:1000,agent_id:null,archived_at:null,meta:{}})
 const chat=files.read("chat")
 for(let id=1;id<=100;id++)chat.messages.push({id,session_id:"chat",role:"assistant",content:normalizeContent("Exact α😀 "+id),created_at:1000,state:"final",finalized_at:1000,reaction:"heart",reaction_created_at:1000})
 files.write(chat)
 }
`
	)
}
async function run(root: string, source: string) {
	const result = await runConversationProcess(root, source + "\n})")
	expect(result.status, result.stderr).toBe(0)
	return result.stdout.trim()
}

it.each(["before", "after"])(
	"recovers an acknowledgement after actual native loss %s publication",
	async (stage) => {
		const root = mkdtempSync(join(tmpdir(), "clara-reaction-worker-"))
		try {
			const source = await runtime(root)
			expect(
				await run(
					root,
					source +
						`
 initialize()
 const review=await prepareReactionReview(),before=readFileSync(files.path("chat"),"utf8")
 writeFileSync(control,JSON.stringify({command:"reaction-review",operation:"ack",phase:${JSON.stringify(stage)},path:files.path("chat")}))
 await acknowledgeReactionReview(review)
 const fault=JSON.parse(readFileSync(marker,"utf8")).text,after=readFileSync(files.path("chat"),"utf8")
 assert.equal(${JSON.stringify(stage)}==="before"?fault===before:fault===after,true,"Fault missed publication boundary or retry repeated a write")
 assert.equal(files.messages("chat").filter(m=>m.reaction_processed).length,100)
 await acknowledgeReactionReview(review)
 assert.equal(readFileSync(files.path("chat"),"utf8"),after)
 console.log("exactly-once;accepted;no-extra-revision")
`,
				),
			).toBe("exactly-once;accepted;no-extra-revision")
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
	30000,
)

it("preserves the reviewed cohort through an owning-process restart", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-reaction-core-restart-"))
	try {
		const source = await runtime(root)
		await run(root, source + `initialize();writeFileSync(retained,JSON.stringify(await prepareReactionReview()))`)
		expect(
			await run(
				root,
				source +
					`
 const review=JSON.parse(readFileSync(retained,"utf8"))
 files.updateMessage("chat",100,m=>{m.reaction_created_at=999000;m.reaction="thumbs_up"})
 await acknowledgeReactionReview(review)
 assert.equal(files.messages("chat").filter(m=>m.reaction_processed).length,99)
 assert.notEqual(files.messages("chat").at(-1).reaction_processed,true)
 const before=readFileSync(files.path("chat"),"utf8")
 await acknowledgeReactionReview(review)
 assert.equal(readFileSync(files.path("chat"),"utf8"),before)
 console.log("restart;newer-reaction-retained;accepted-work-preserved")
`,
			),
		).toBe("restart;newer-reaction-retained;accepted-work-preserved")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}, 30000)

it("keeps Core responsive and routes simultaneous async and sync replies to their callers", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-reaction-async-"))
	try {
		expect(
			await run(
				root,
				(await runtime(root)) +
					`
 initialize();writeFileSync(control,JSON.stringify({command:"reaction-review",operation:"prepare",phase:"delay"}))
 let tick=false
 const pending=prepareReactionReview()
 await new Promise(resolve=>setTimeout(()=>{tick=true;resolve()},10))
 assert.equal(tick,true)
 assert.equal((await pending).reactions.length,100)
 const pure=Array.from({length:20},(_,i)=>conversationQuery.async({op:"search-has-words",query:i%2?"words":""}))
 assert.equal(conversationQuery({op:"search-has-words",query:"synchronous"}),true)
 assert.deepEqual(await Promise.all(pure),Array.from({length:20},(_,i)=>!!(i%2)))
 console.log("event-loop-responsive;all-replies-owned")
`,
			),
		).toBe("event-loop-responsive;all-replies-owned")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}, 30000)
