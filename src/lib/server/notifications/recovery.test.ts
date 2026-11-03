import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { FileChatStore } from "../chat/file-store"
import { postUserNotification } from "./system-channel"
import { PushStore, type PushSubscription } from "./push-store"
import { deliverPush } from "./push"

const native = vi.hoisted(() => ({ root: "", executable: "", fault: "" }))
vi.mock("../chat/conversation-engine.ts", async () => {
	const { createGoQuery } = await import("../core/go-engine.ts")
	return {
		conversationQuery: createGoQuery(
			() => native.executable,
			() => resolve("scripts/go-engine-worker.mjs"),
		),
	}
})
beforeAll(() => {
	native.root = mkdtempSync(join(tmpdir(), "notification-recovery-"))
	native.executable = join(native.root, "relay")
	native.fault = join(native.root, "fault.json")
	writeFileSync(
		native.executable,
		`#!${process.execPath}
const {spawn}=require('node:child_process'),fs=require('node:fs'),{createInterface}=require('node:readline');
const child=spawn(${JSON.stringify(resolve(".bin/conversations"))},[],{stdio:['pipe','pipe','inherit']});
let withheld=false;
function die(){child.kill('SIGKILL');process.kill(process.pid,'SIGKILL')}
createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);let f;try{f=JSON.parse(fs.readFileSync(${JSON.stringify(native.fault)},'utf8'))}catch{}
 if(f&&q.op==='autonomy'&&q.action==='notification'&&q.command===f.command){
  fs.unlinkSync(${JSON.stringify(native.fault)});
  if(f.phase==='before')return die();
  withheld=true;
 }
 child.stdin.write(line+'\\n');
});
createInterface({input:child.stdout}).on('line',line=>{
 if(withheld)return die();
 process.stdout.write(line+'\\n');
});
process.stdin.on('end',()=>child.kill());child.on('exit',code=>process.exit(code??1));
`,
	)
	chmodSync(native.executable, 0o755)
})
afterAll(() => rmSync(native.root, { recursive: true, force: true }))
function fault(command: string, phase: string) {
	writeFileSync(native.fault, JSON.stringify({ command, phase }))
}
function files() {
	const root = mkdtempSync(join(native.root, "profile-"))
	return { store: new PushStore(root), files: new FileChatStore(join(root, "chats"), "notification-test", false) }
}
const row = (): PushSubscription => ({
	id: "endpoint",
	fid: "fixture_firebase_installation",
	platform: "web",
	binding: "fixture-session",
	afterId: 0,
	failures: 0,
	retryAt: 0,
})
for (const phase of ["before", "after"]) {
	it(`retains one notification and its unread receipt after worker loss ${phase} publication`, () => {
		const context = files()
		fault("post", phase)
		const receipt = postUserNotification({ message: "A durable notice" }, context.files)
		expect(context.files.messages("system_notifications").map((m) => m.id)).toEqual([receipt.messageId])
		expect(readFileSync(context.files.path("system_notifications"), "utf8")).toContain("clara:read-pending")
	})
	it(`recovers registration, failure settlement and unsubscribe ${phase} their replies`, () => {
		const { store, files: history } = files()
		const request = {
			input: {
				id: "fixture_installation_1234",
				fid: "fixture_firebase_installation",
				platform: "web",
				userId: "one",
			},
			userId: "one",
			cookie: "one.1800000000000.fixture",
			profiles: [store.directory],
			chatDirectory: history.directory,
		}
		fault("register", phase)
		const registered = store.query<PushSubscription>("register", request)
		expect(store.read()).toEqual([registered])
		const message = postUserNotification({ message: "Pending" }, history)
		fault("settle", phase)
		store.query("settle", {
			subscription: registered,
			messageId: message.messageId,
			code: "messaging/server-unavailable",
			now: 1000,
		})
		expect(store.read()[0]).toMatchObject({ failures: 1, retryAt: 16000, afterId: 0 })
		fault("remove", phase)
		store.query("remove", { id: request.input.id, binding: registered.binding })
		expect(store.read()).toEqual([])
	})
	it(`never repeats an accepted provider send after worker loss ${phase} acknowledgement`, async () => {
		const { store, files: history } = files()
		writeFileSync(store.path, JSON.stringify([row()]))
		const notice = postUserNotification({ message: "Pending" }, history)
		const send = vi.fn().mockImplementation(() => {
			fault("settle", phase)
			return Promise.resolve()
		})
		await deliverPush(store, history, send, 1000)
		expect(send).toHaveBeenCalledTimes(1)
		expect(store.read()[0].afterId).toBe(notice.messageId)
	})
}
it.each(["success", "transient failure"])(
	"retains a provider %s while unavailable local storage is repaired",
	async (outcome) => {
		const { store, files: history } = files()
		writeFileSync(store.path, JSON.stringify([row()]))
		const notice = postUserNotification({ message: "Pending" }, history)
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		let restore: ReturnType<typeof setTimeout> | undefined
		const send = vi.fn().mockImplementation(() => {
			renameSync(store.path, store.path + ".retained")
			restore = setTimeout(() => renameSync(store.path + ".retained", store.path), 50)
			if (outcome === "transient failure")
				return Promise.reject(Object.assign(new Error("Unavailable"), { code: "messaging/server-unavailable" }))
			return Promise.resolve()
		})
		try {
			await deliverPush(store, history, send, 1000)
			expect(send).toHaveBeenCalledTimes(1)
			expect(store.read()[0]).toMatchObject(
				outcome === "success"
					? { afterId: notice.messageId, failures: 0 }
					: { afterId: 0, failures: 1, retryAt: 16000 },
			)
			expect(warning).toHaveBeenCalled()
		} finally {
			clearTimeout(restore)
			warning.mockRestore()
		}
	},
)
it("isolates damaged entries and normalizes numeric strings while retaining unknown fields", async () => {
	const { store, files: history } = files()
	const damaged = { id: "damaged", afterId: null },
		healthy = { ...row(), afterId: "0", failures: "0", retryAt: "0", extra: "retained" }
	writeFileSync(store.path, JSON.stringify([damaged, healthy]))
	const notice = postUserNotification({ message: "Pending" }, history)
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined),
		send = vi.fn().mockResolvedValue(undefined)
	try {
		await deliverPush(store, history, send, 1000)
		expect(send).toHaveBeenCalledTimes(1)
		expect(JSON.parse(readFileSync(store.path, "utf8"))).toEqual([
			damaged,
			{ ...row(), afterId: notice.messageId, extra: "retained" },
		])
	} finally {
		warning.mockRestore()
	}
})
it("does not modify a replacement registration or increment a replayed failure twice", () => {
	const { store, files: history } = files(),
		sent = row()
	writeFileSync(store.path, JSON.stringify([sent]))
	const messageId = postUserNotification({ message: "Pending" }, history).messageId
	const settlement = { subscription: sent, messageId, code: "messaging/server-unavailable", now: 1000 }
	store.query("settle", settlement)
	store.query("settle", settlement)
	expect(store.read()[0].failures).toBe(1)
	const replacement = { ...sent, fid: "replacement_installation" }
	writeFileSync(store.path, JSON.stringify([replacement]))
	store.query("settle", { ...settlement, code: undefined })
	expect(store.read()).toEqual([replacement])
})
it("retains an unavailable registry and rejects replacement of its observed directory", () => {
	const { store } = files()
	writeFileSync(store.path, JSON.stringify([row()]))
	store.read()
	renameSync(store.path, store.path + ".retained")
	expect(() => store.read()).toThrow()
	expect(readFileSync(store.path + ".retained", "utf8")).toContain("endpoint")
	renameSync(store.path + ".retained", store.path)
	renameSync(store.directory, store.directory + ".retained")
	expect(() => store.read()).toThrow()
	renameSync(store.directory + ".retained", store.directory)
	expect(store.read()).toEqual([row()])
})

it("does not acknowledge a provider error with an empty code", async () => {
	const { store, files: history } = files()
	writeFileSync(store.path, JSON.stringify([row()]))
	postUserNotification({ message: "Pending" }, history)
	const send = vi.fn().mockRejectedValue({ code: "" })
	await deliverPush(store, history, send, 1000)
	expect(store.read()[0]).toMatchObject({ afterId: 0, failures: 1, retryAt: 16000, lastError: "" })
})

it("retains an accepted send when its matching subscription is damaged until that row is repaired", async () => {
	const { store, files: history } = files(),
		subscription = row()
	writeFileSync(store.path, JSON.stringify([subscription]))
	const notice = postUserNotification({ message: "Pending" }, history)
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	let repair: ReturnType<typeof setTimeout> | undefined
	const send = vi.fn().mockImplementation(() => {
		writeFileSync(store.path, JSON.stringify([{ ...subscription, afterId: null }]))
		repair = setTimeout(
			() => writeFileSync(store.path, JSON.stringify([{ ...subscription, extra: "retained" }])),
			50,
		)
		return Promise.resolve()
	})
	try {
		await deliverPush(store, history, send, 1000)
		expect(send).toHaveBeenCalledTimes(1)
		expect(
			(JSON.parse(readFileSync(store.path, "utf8")) as (PushSubscription & { extra: string })[])[0],
		).toMatchObject({
			afterId: notice.messageId,
			extra: "retained",
		})
		expect(warning).toHaveBeenCalled()
	} finally {
		clearTimeout(repair)
		warning.mockRestore()
	}
})

it("acknowledges an accepted send when the same installation renews during delivery", async () => {
	const { store, files: history } = files(),
		subscription = { ...row(), failures: 1, retryAt: 1000 }
	writeFileSync(store.path, JSON.stringify([subscription]))
	const notice = postUserNotification({ message: "Pending" }, history)
	const send = vi.fn().mockImplementation(() => {
		writeFileSync(store.path, JSON.stringify([{ ...row(), extra: "renewed" }]))
		return Promise.resolve()
	})
	await deliverPush(store, history, send, 1000)
	expect(store.read()).toEqual([{ ...row(), afterId: notice.messageId, extra: "renewed" }])
	expect(send).toHaveBeenCalledTimes(1)
})
