import { afterAll, beforeAll, expect, it, vi } from "vitest"
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { AutonomyScheduleStore } from "./schedule"
import { deleteTopic, readTopic, writeTopic } from "./topics"
import { ensureAutonomySession } from "./sessions"
import { FileChatStore } from "../chat/file-store"
import { runWithUserContext } from "../core/users"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { createPersistentChatRun, finishRun } from "../chat/run-state"
import { cycleCompletedAt } from "./cycle-work"
import { autonomySchedules } from "./schedule"
import { normalizeContent } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { emitRunParts } from "../chat/run-state"
import { requestFollowUp, runFollowUpTick } from "../chat/follow-ups"
import { readFollowUp, cancelFollowUp } from "../chat/follow-up-store"
import { queueChatMessage, processChatMessageQueue, retryQueuedChatMessage } from "../chat/message-queue"
import { queuedRecords, queueReceipt, clearQueueRecords, queueQuery } from "../chat/queue-store"

const followUpRunner = vi.hoisted(() => ({
	calls: [] as string[],
	registration: null as { phase: string; skip: number } | null,
}))
vi.mock("../chat/runner", async () => {
	const state = await import("../chat/run-state")
	return {
		...state,
		startPersistentChatRun: (body: { sessionId: string }, runId: string) => {
			if (followUpRunner.registration) {
				fault("write", "", followUpRunner.registration.phase, undefined, followUpRunner.registration.skip)
				followUpRunner.registration = null
			}
			const run = state.createPersistentChatRun(body.sessionId, runId)
			followUpRunner.calls.push(runId)
			state.emitRunParts(run, [{ type: "text", text: "One later thought" }])
			state.finishRun(run, "done")
			return { run, completion: Promise.resolve() }
		},
	}
})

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
	native.root = mkdtempSync(join(tmpdir(), "autonomy-recovery-"))
	native.executable = join(native.root, "relay")
	native.fault = join(native.root, "fault.json")
	writeFileSync(
		native.executable,
		`#!${process.execPath}
const {spawn}=require('node:child_process'),fs=require('node:fs'),{createInterface}=require('node:readline');
const child=spawn(${JSON.stringify(resolve(".bin/conversations"))},[],{stdio:['pipe','pipe','inherit']});
let withheld;
function die(){child.kill('SIGKILL');process.kill(process.pid,'SIGKILL')}
createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);let f;try{f=JSON.parse(fs.readFileSync(${JSON.stringify(native.fault)},'utf8'))}catch{}
 if(f&&((q.op==='autonomy'&&q.action===f.action&&q.command===f.command)||(q.op==='job'&&f.action==='job'&&q.method===f.command)||(q.op===f.action&&f.command===''))){
  if(f.skip>0){f.skip--;fs.writeFileSync(${JSON.stringify(native.fault)},JSON.stringify(f));child.stdin.write(line+'\\n');return}
  fs.unlinkSync(${JSON.stringify(native.fault)});
  if(f.phase==='before')return die();
  withheld=f;
 }
 child.stdin.write(line+'\\n');
});
createInterface({input:child.stdout}).on('line',line=>{
 if(withheld){if(withheld.change)fs.writeFileSync(withheld.change,'Concurrent edit');return die()}
 process.stdout.write(line+'\\n');
});
process.stdin.on('end',()=>child.kill());
child.on('exit',code=>process.exit(code??1));
`,
	)
	chmodSync(native.executable, 0o755)
})
afterAll(() => rmSync(native.root, { recursive: true, force: true }))
function fault(action: string, command: string, phase: string, change?: string, skip = 0) {
	writeFileSync(native.fault, JSON.stringify({ action, command, phase, change, skip }))
}
it.each(["queued reply", "source edit"])("does not replay a lost claim after a concurrent %s", (change) => {
	runWithUserContext(`follow-up-concurrent-${change.replaceAll(" ", "-")}`, () => {
		fixtureSession(chatStore(), "chat")
		chatStore().appendMessage("chat", "user", normalizeContent("A moment"))
		const run = createPersistentChatRun("chat")
		emitRunParts(run, [{ type: "text", text: "Take your time" }])
		requestFollowUp("chat", run.assistantMessageId, "one", 0)
		finishRun(run, "done")
		getToolJobStore().files.ensure()
		followUpRunner.calls = []
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
		try {
			fault("job", "followUpPlan", "after")
			runFollowUpTick()
			expect(readFollowUp(chatStore().directory, "chat")?.status).toBe("claimed")
			if (change === "queued reply")
				queueChatMessage({ sessionId: "chat", requestId: "concurrent", content: normalizeContent("I am back") })
			else
				chatStore().updateMessage("chat", run.assistantMessageId, (message) => {
					message.content = normalizeContent("Edited source")
				})
			runFollowUpTick()
			expect(readFollowUp(chatStore().directory, "chat")?.status).toBe("cancelled")
			expect(followUpRunner.calls).toHaveLength(0)
		} finally {
			errors.mockRestore()
		}
	})
})
for (const phase of ["before", "after"]) {
	it(`recovers accepted input ${phase} publication and confirms a replay before acknowledging it`, () => {
		runWithUserContext(`follow-up-input-${phase}`, () => {
			fixtureSession(chatStore(), "chat")
			chatStore().appendMessage("chat", "user", normalizeContent("A moment"))
			const run = createPersistentChatRun("chat")
			emitRunParts(run, [{ type: "text", text: "Take your time" }])
			requestFollowUp("chat", run.assistantMessageId, "choice", 30)
			finishRun(run, "done")
			const input = { sessionId: "chat", requestId: "reply", content: normalizeContent("I am back") }
			fault("queue", "accept", phase)
			const accepted = queueChatMessage(input)
			fault("queue", "accept", phase)
			expect(queueChatMessage(input).id).toBe(accepted.id)
			const before = readFileSync(chatStore().path("chat"))
			expect(queueChatMessage(input).id).toBe(accepted.id)
			expect(readFileSync(chatStore().path("chat"))).toEqual(before)
			expect(queuedRecords().filter((row) => row.request_id === "reply")).toHaveLength(1)
			expect(readFollowUp(chatStore().directory, "chat")?.status).toBe("cancelled")
		})
	})
	it(`recovers follow-up choices and cancellation ${phase} publication without duplicate invocations`, () => {
		runWithUserContext(`follow-up-choice-${phase}`, () => {
			fixtureSession(chatStore(), "chat")
			chatStore().appendMessage("chat", "user", normalizeContent("A moment"))
			const run = createPersistentChatRun("chat")
			emitRunParts(run, [{ type: "text", text: "Take your time" }])
			fault("follow-up", "request", phase)
			expect(requestFollowUp("chat", run.assistantMessageId, "one", 0.5)).toBe(0.5)
			expect(requestFollowUp("chat", run.assistantMessageId, "one", 40)).toBe(0.5)
			expect(readFollowUp(chatStore().directory, "chat")?.requests).toEqual([{ id: "one", seconds: 0.5 }])
			fault("follow-up", "cancel", phase)
			cancelFollowUp(chatStore().directory, "chat")
			expect(readFollowUp(chatStore().directory, "chat")?.status).toBe("cancelled")
			finishRun(run, "done")
			expect(existsSync(native.fault)).toBe(false)
		})
	})
	it(`recovers a follow-up claim ${phase} its reply, and never repeats a registered run after worker replacement`, () => {
		runWithUserContext(`follow-up-claim-${phase}`, () => {
			fixtureSession(chatStore(), "chat")
			chatStore().appendMessage("chat", "user", normalizeContent("A moment"))
			const run = createPersistentChatRun("chat")
			emitRunParts(run, [{ type: "text", text: "Take your time" }])
			requestFollowUp("chat", run.assistantMessageId, "one", 0)
			finishRun(run, "done")
			getToolJobStore().files.ensure()
			followUpRunner.calls = []
			const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
			try {
				fault("job", "followUpPlan", phase)
				runFollowUpTick()
				expect(followUpRunner.calls).toHaveLength(0)
				const interrupted = readFollowUp(chatStore().directory, "chat")!
				expect(interrupted.status).toBe(phase === "after" ? "claimed" : "pending")
				runFollowUpTick()
				expect(followUpRunner.calls).toHaveLength(1)
				if (phase === "after") expect(followUpRunner.calls[0]).toBe(interrupted.runId)
				fault("job", "followUpPlan", "before")
				runFollowUpTick()
				runFollowUpTick()
				expect(followUpRunner.calls).toHaveLength(1)
				expect(readFollowUp(chatStore().directory, "chat")?.status).toBe("finished")
				expect(existsSync(native.fault)).toBe(false)
			} finally {
				errors.mockRestore()
			}
		})
	})
	it(`recovers cycle transitions ${phase} publication without duplicate rest choices or changed deadlines`, () => {
		const root = join(native.root, `schedule-${phase}`),
			store = new AutonomyScheduleStore((user) => join(root, user))
		const scope = { kind: "generic" as const, userId: "clara" }
		store.ensure(scope, 1000, 10000)
		fault("schedule", "begin", phase)
		store.begin(scope, "cycle", 11000)
		fault("schedule", "request", phase)
		expect(store.request(scope, "cycle", "invocation", 9.25)).toBe(9.25)
		expect(store.request(scope, "cycle", "invocation", 40)).toBe(9.25)
		expect(store.read(scope)?.cycle?.requests).toEqual([{ id: "invocation", minutes: 9.25 }])
		fault("schedule", "complete", phase)
		expect(store.complete(scope, 1000, 12000)).toEqual({
			nextWakeAt: 567000,
			completedAt: 12000,
			lastRestMinutes: 9.25,
			cycle: null,
		})
		expect(readdirSync(join(root, "clara", "autonomy"))).toEqual(["generic.json"])
		expect(existsSync(native.fault)).toBe(false)
	})
	it(`recovers topic create, edit and delete ${phase} publication with their original receipts`, () => {
		const root = join(native.root, `topics-${phase}`)
		fault("topic", "write", phase)
		writeTopic("garden.md", "First 🌿", true, root)
		expect(readTopic("garden.md", root)).toBe("First 🌿")
		expect(() => writeTopic("garden.md", "First 🌿", true, root)).toThrow()
		fault("topic", "write", phase)
		writeTopic("garden.md", "Second", false, root)
		expect(readTopic("garden.md", root)).toBe("Second")
		fault("topic", "delete", phase)
		expect(deleteTopic("garden.md", root)).toBe(true)
		expect(deleteTopic("garden.md", root)).toBe(false)
		expect(readdirSync(root)).toEqual([])
	})
	it(`recovers session creation and rotation ${phase} publication without duplicate conversations`, () => {
		const handle = new FileChatStore(join(native.root, `chats-${phase}`), "clara", false)
		fault("session", "ensure", phase)
		const original = ensureAutonomySession("generic", "clara", 1000, handle)
		fault("session", "ensure", phase)
		const current = ensureAutonomySession("generic", "clara", 6 * 3600000, handle, 1000)
		expect(current).not.toBe(original)
		expect(ensureAutonomySession("generic", "clara", 6 * 3600000, handle, 1000)).toBe(current)
		expect(
			handle
				.sessions()
				.filter((row) => row.archived_at === null)
				.map((row) => row.id),
		).toEqual([current])
		expect(handle.session(original)?.archived_at).not.toBeNull()
	})
}
it("preserves concurrent topic content when a published update reply is lost", () => {
	const root = join(native.root, "concurrent")
	writeTopic("garden.md", "Old", true, root)
	fault("topic", "write", "after", join(root, "garden.md"))
	expect(() => writeTopic("garden.md", "Intended", false, root)).toThrow("changed while")
	expect(readTopic("garden.md", root)).toBe("Concurrent edit")
})
it("blocks a replaced profile after reconnect while another profile keeps making progress", () => {
	const root = join(native.root, "profiles"),
		store = new AutonomyScheduleStore((user) => join(root, user))
	const scope = { kind: "generic" as const, userId: "clara" }
	store.begin(scope, "cycle", 1000)
	renameSync(join(root, "clara"), join(root, "retained"))
	// This is a different tree at the same path, not an empty authoritative store.
	mkdirSync(join(root, "clara"))
	fault("schedule", "read", "before")
	const other = { kind: "user" as const, userId: "user-1" }
	store.begin(other, "healthy", 1000)
	expect(() => store.read(scope)).toThrow()
	rmSync(join(root, "clara"), { recursive: true })
	renameSync(join(root, "retained"), join(root, "clara"))
	expect(store.read(scope)?.cycle?.runId).toBe("cycle")
	expect(store.read(other)?.cycle?.runId).toBe("healthy")
	expect(readFileSync(join(root, "clara", "autonomy", "generic.json"), "utf8")).toContain("cycle")
})

for (const phase of ["before", "after"]) {
	it(`retains ordinary unfinished jobs across a lost completion-check reply ${phase} dispatch`, () => {
		vi.useFakeTimers()
		vi.setSystemTime(100000)
		try {
			runWithUserContext(`autonomy-job-${phase}`, () => {
				const scope = { kind: "user" as const, userId: `autonomy-job-${phase}` }
				const sessionId = ensureAutonomySession(scope.kind, scope.userId)
				const run = createPersistentChatRun(sessionId)
				autonomySchedules.begin(scope, run.id, run.createdAt)
				const cycle = autonomySchedules.read(scope)!.cycle!
				const jobs = getToolJobStore()
				const job = jobs.create({
					name: "read_doc",
					args: { path: "example.md" },
					callId: "one-job",
					owner: { userId: scope.userId, sessionId, runId: run.id, workspace: "/tmp" },
					resources: [],
					dependencies: [],
				})
				finishRun(run, "done")
				fault("job", "autonomyComplete", phase)
				expect(() => cycleCompletedAt(scope, cycle)).toThrow()
				expect(cycleCompletedAt(scope, cycle)).toBeNull()
				expect(autonomySchedules.read(scope)?.cycle?.runId).toBe(run.id)
				jobs.finish(job.id, "succeeded", { ok: true, text: "done once" })
				expect(cycleCompletedAt(scope, cycle)).toBeNull()
				jobs.markDelivered(job.id)
				vi.setSystemTime(120000)
				expect(cycleCompletedAt(scope, cycle)).toBe(120000)
				expect(jobs.getMetadata(job.id)).toMatchObject({ id: job.id, status: "succeeded" })
			})
		} finally {
			vi.useRealTimers()
		}
	})
}

for (const phase of ["before", "after"]) {
	it(`recovers a queue claim ${phase} its reply without another run after registration`, async () => {
		await runWithUserContext(`queue-claim-${phase}`, async () => {
			fixtureSession(chatStore(), "chat")
			const row = queueChatMessage({
				sessionId: "chat",
				requestId: "once",
				content: normalizeContent("One request"),
			})
			getToolJobStore().files.ensure()
			followUpRunner.calls = []
			const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
			try {
				fault("job", "queuePlan", phase)
				await processChatMessageQueue()
				expect(followUpRunner.calls).toHaveLength(0)
				const interrupted = queueReceipt("once")!
				expect(interrupted.status).toBe(phase === "after" ? "running" : "queued")
				await processChatMessageQueue()
				await new Promise<void>((resolve) => setImmediate(resolve))
				expect(followUpRunner.calls).toHaveLength(1)
				if (phase === "after") expect(followUpRunner.calls[0]).toBe(interrupted.run_id)
				fault("queue", "read", "before")
				expect(queueReceipt("once")?.status).toBe("done")
				await processChatMessageQueue()
				expect(followUpRunner.calls).toHaveLength(1)
				expect(
					chatStore()
						.messages("chat")
						.filter((message) => message.role === "user"),
				).toHaveLength(1)
				expect(queueReceipt("once")?.id).toBe(row.id)
				expect(existsSync(native.fault)).toBe(false)
			} finally {
				log.mockRestore()
			}
		})
	})
	it(`recovers a retry ${phase} its reply and preserves the accepted action`, () => {
		runWithUserContext(`queue-retry-${phase}`, () => {
			fixtureSession(chatStore(), "chat")
			const row = queueChatMessage({
				sessionId: "chat",
				requestId: "once",
				content: normalizeContent("One request"),
			})
			const jobs = getToolJobStore()
			const job = jobs.create({
				name: "write_file",
				args: {},
				callId: "accepted",
				owner: { userId: chatStore().userId, sessionId: "chat", runId: "old", workspace: "/tmp" },
				resources: [],
				dependencies: [],
			})
			queueQuery("update", { id: row.id, changes: { status: "failed", run_id: "old", error: "Disconnected" } })
			jobs.files.ensure()
			fault("job", "queueRetry", phase)
			expect(retryQueuedChatMessage(row.id, "chat")).toBe(true)
			expect(JSON.parse(queueReceipt("once")!.options)).toMatchObject({ resumeJobIds: [job.id] })
			expect(jobs.getMetadata(job.id)?.status).toBe("queued")
			expect(existsSync(native.fault)).toBe(false)
		})
	})
	for (const write of [1, 2])
		it(`recovers a partial run registration ${phase} write ${write} without a duplicate user or execution`, async () => {
			await runWithUserContext(`queue-registration-${phase}-${write}`, async () => {
				fixtureSession(chatStore(), "chat")
				queueChatMessage({ sessionId: "chat", requestId: "once", content: normalizeContent("One request") })
				getToolJobStore().files.ensure()
				followUpRunner.calls = []
				const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
				try {
					followUpRunner.registration = { phase, skip: write - 1 }
					await processChatMessageQueue()
					expect(followUpRunner.calls).toHaveLength(0)
					expect(queueReceipt("once")?.status).toBe("running")
					// Normal startup recovery owns an already registered interrupted attempt.
					const { recoverFileChats } = await import("../chat/recovery")
					recoverFileChats(chatStore())
					await processChatMessageQueue()
					await new Promise<void>((resolve) => setImmediate(resolve))
					expect(followUpRunner.calls).toHaveLength(1)
					expect(queueReceipt("once")?.status).toBe("done")
					expect(
						chatStore()
							.messages("chat")
							.filter((message) => message.role === "user"),
					).toHaveLength(1)
					expect(existsSync(native.fault)).toBe(false)
				} finally {
					followUpRunner.registration = null
					log.mockRestore()
				}
			})
		})
}
it("keeps send receipts after clear/delete so lost acknowledgements cannot resurrect input", () => {
	runWithUserContext("queue-discarded-replays", () => {
		fixtureSession(chatStore(), "chat")
		const input = { sessionId: "chat", requestId: "cleared", content: normalizeContent("Do this once") }
		const row = queueChatMessage(input)
		clearQueueRecords("chat")
		expect(queueChatMessage(input)).toMatchObject({ id: row.id, status: "done" })
		const firstInput = { requestId: "first-send", content: normalizeContent("One new chat") }
		const first = queueChatMessage(firstInput)
		expect(chatStore().delete(first.sessionId)).toBe(true)
		expect(chatStore().session(first.sessionId)).toBeNull()
		expect(queueChatMessage(firstInput)).toMatchObject({ id: first.id, sessionId: first.sessionId, status: "done" })
	})
})
