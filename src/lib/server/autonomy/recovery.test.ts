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
import { runWithUserContext, currentUserId } from "../core/users"
import { parseWorkflow } from "../tools/workflows/spec"
import { parseMagiVote } from "../instructions/magi"
import { WorkflowCoordinator } from "../tools/workflows/coordinator"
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
				fault("chatRun", "create", followUpRunner.registration.phase)
				followUpRunner.registration = null
			}
			const run = state.createPersistentChatRun(body.sessionId, runId)
			followUpRunner.calls.push(runId)
			state.emitRunParts(run, [{ type: "text", text: "One later thought" }])
			void state.finishRun(run, "done")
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
		void finishRun(run, "done")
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
			void finishRun(run, "done")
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
			void finishRun(run, "done")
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
			void finishRun(run, "done")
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
				void finishRun(run, "done")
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
	it(`reconciles atomic run registration ${phase} a lost reply without a duplicate user or execution`, async () => {
		await runWithUserContext(`queue-registration-${phase}`, async () => {
			fixtureSession(chatStore(), "chat")
			queueChatMessage({ sessionId: "chat", requestId: "once", content: normalizeContent("One request") })
			getToolJobStore().files.ensure()
			followUpRunner.calls = []
			const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
			try {
				followUpRunner.registration = { phase, skip: 0 }
				await processChatMessageQueue()
				expect(followUpRunner.calls).toHaveLength(1)
				expect(queueReceipt("once")?.status).toBe("done")
				// Atomic registration reconciles before the real runner starts.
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

for (const phase of ["before", "after"]) {
	it(`recovers native workflow admission ${phase} a lost reply and activates its accepted worker once`, async () => {
		await runWithUserContext(`workflow-admission-${phase}`, async () => {
			fixtureSession(chatStore(), "chat")
			const jobs = getToolJobStore()
			const wake = vi.fn()
			const workflow = new WorkflowCoordinator(jobs, wake)
			const job = jobs.create({
				name: "spawn_clara_agent",
				args: { prompt: "One accepted worker" },
				callId: "root",
				owner: {
					userId: currentUserId(),
					sessionId: "chat",
					runId: "parent",
					profile: "chat",
					workspace: "/fixture",
				},
				resources: [],
				dependencies: [],
			})
			jobs.claim(job.id)
			jobs.pending(job.id, [{ kind: "workflow", id: job.id }], workflow.start(job))
			followUpRunner.calls = []
			fault("job", "workflowPlan", phase)
			await expect(workflow.poll(jobs.get(job.id)!, new AbortController().signal)).rejects.toThrow()
			expect(followUpRunner.calls).toHaveLength(0)
			await workflow.poll(jobs.get(job.id)!, new AbortController().signal)
			expect(wake).toHaveBeenCalledOnce()
			expect(workflow.iterations.list(job.id)).toHaveLength(1)
			await processChatMessageQueue()
			await new Promise<void>((resolve) => setImmediate(resolve))
			expect(followUpRunner.calls).toHaveLength(1)
			fault("job", "workflowPlan", "before")
			await expect(workflow.poll(jobs.get(job.id)!, new AbortController().signal)).rejects.toThrow()
			expect(await workflow.poll(jobs.get(job.id)!, new AbortController().signal)).toMatchObject({
				ok: true,
				text: "One later thought",
			})
			expect(followUpRunner.calls).toHaveLength(1)
			expect(queuedRecords()).toHaveLength(1)
			expect(
				chatStore()
					.messages(workflow.iterations.list(job.id)[0].sessionId!)
					.filter((message) => message.role === "user"),
			).toHaveLength(1)
			expect(existsSync(native.fault)).toBe(false)
		})
	})
}

for (const phase of ["before", "after"]) {
	it(`repeats only the pure workflow calculation ${phase} native-worker replacement`, () => {
		fault("workflow", "", phase)
		expect(parseWorkflow("foreach", { items: [1], body: { tool: "fixture" } })).toMatchObject({
			kind: "foreach",
			limit: 1,
		})
		fault("workflow", "", phase)
		expect(parseMagiVote("VOTE: approve\nREASONING: Kept.")).toEqual({ vote: "approve", reasoning: "Kept." })
		expect(existsSync(native.fault)).toBe(false)
	})
}

for (const phase of ["before", "after"]) {
	it(`recovers direct iteration admission and result publication ${phase} native reply loss without another child`, async () => {
		await runWithUserContext(`workflow-direct-${phase}`, async () => {
			fixtureSession(chatStore(), "chat")
			const jobs = getToolJobStore()
			const workflow = new WorkflowCoordinator(jobs)
			const job = jobs.create({
				name: "repeat",
				args: {
					count: 1,
					body: { tool: "write_file", args: { path: "/fixture/never-executed", content: "Saved" } },
				},
				callId: "root",
				owner: { userId: currentUserId(), sessionId: "chat", runId: "parent", workspace: "/fixture" },
				resources: [],
				dependencies: [],
			})
			jobs.claim(job.id)
			jobs.pending(job.id, [{ kind: "workflow", id: job.id }], workflow.start(job))
			fault("job", "workflowPlan", phase)
			await expect(workflow.poll(jobs.get(job.id)!, new AbortController().signal)).rejects.toThrow()
			await workflow.poll(jobs.get(job.id)!, new AbortController().signal)
			const child = jobs.children(job.id)[0]
			expect(jobs.children(job.id)).toHaveLength(1)
			jobs.finish(child.id, "succeeded", { ok: true, text: "Saved outcome" })
			fault("job", "workflowPlan", phase)
			await expect(workflow.poll(jobs.get(job.id)!, new AbortController().signal)).rejects.toThrow()
			expect(await workflow.poll(jobs.get(job.id)!, new AbortController().signal)).toMatchObject({
				ok: true,
				data: { completed: 1, results: [{ result: { text: "Saved outcome" } }] },
			})
			expect(jobs.children(job.id).map((value) => value.id)).toEqual([child.id])
			expect(existsSync(native.fault)).toBe(false)
		})
	})
}

for (const phase of ["before", "after"]) {
	it(`recovers cancellation ${phase} a lost native reply without starting the accepted worker`, async () => {
		await runWithUserContext(`workflow-cancellation-${phase}`, async () => {
			fixtureSession(chatStore(), "chat")
			const jobs = getToolJobStore()
			const workflow = new WorkflowCoordinator(jobs)
			const parent = jobs.create({
				name: "repeat",
				args: { count: 2, body: { prompt: "Never execute after cancellation" } },
				callId: "root",
				owner: { userId: currentUserId(), sessionId: "chat", runId: "parent", workspace: "/fixture" },
				resources: [],
				dependencies: [],
			})
			jobs.claim(parent.id)
			jobs.pending(parent.id, [{ kind: "workflow", id: parent.id }], workflow.start(parent))
			await workflow.poll(jobs.get(parent.id)!, new AbortController().signal)
			const row = workflow.iterations.list(parent.id)[0]
			jobs.requestCancellation(parent.id)
			followUpRunner.calls = []
			fault("job", "workflowCancel", phase)
			expect(() => jobs.files.request("workflowCancel", parent.id)).toThrow()
			expect(jobs.files.request("workflowCancel", parent.id)).toMatchObject({
				sessions: [row.sessionId],
				children: [],
			})
			await processChatMessageQueue()
			expect(await workflow.poll(jobs.get(parent.id)!, new AbortController().signal)).toMatchObject({
				ok: false,
				data: { cancelled: true },
			})
			expect(followUpRunner.calls).toHaveLength(0)
			expect(workflow.iterations.list(parent.id)).toHaveLength(1)
			expect(queuedRecords()).toHaveLength(1)
			expect(existsSync(native.fault)).toBe(false)
		})
	})
}

for (const phase of ["before", "after"]) {
	it(`reconciles chat lifecycle ${phase} native publication without duplicated content, rows or callbacks`, async () => {
		await runWithUserContext(`chat-lifecycle-${phase}`, async () => {
			fixtureSession(chatStore(), "chat")
			const state = await import("../chat/run-state")
			const completed = vi.fn()
			const stop = state.onChatRunComplete(completed)
			try {
				fault("chatRun", "create", phase)
				const run = state.createPersistentChatRun("chat", "stable-run")
				const received = vi.fn<(event: import("$lib/chat-stream").ChatStreamEvent | null) => void>()
				state.subscribeChatRun(run, received)
				fault("chatRun", "flush", phase)
				state.emitRunParts(run, [
					{ type: "text", text: "Saved" },
					{ type: "tool_result", id: "accepted", name: "fixture", result: "Saved action" },
				])
				expect(received.mock.calls.filter(([event]) => event?.type === "text")).toHaveLength(1)
				const original = run.assistantMessageId
				fault("chatRun", "split", phase)
				const next = state.splitAssistantMessage(run)
				expect(next).not.toBe(original)
				const checkpoint = state.beginRunAttempt(run)
				state.emitRunParts(run, [
					{ type: "text", text: "Failed prose" },
					{ type: "image", assetId: "saved", filename: "saved.png", mimeType: "image/png" },
				])
				fault("chatRun", "retry", phase)
				state.retryRunAttempt(run, checkpoint, 1)
				fault("chatRun", "finish", phase)
				void state.finishRun(run, "done")
				expect(run.status).toBe("done")
				expect(completed).toHaveBeenCalledOnce()
				expect(
					chatStore()
						.messages("chat")
						.filter((message) => message.role === "assistant"),
				).toHaveLength(2)
				expect(JSON.stringify(chatStore().messages("chat"))).not.toContain("Failed prose")
				expect(chatStore().messages("chat")[1].content.parts).toMatchObject([
					{ type: "image", assetId: "saved" },
				])
				void state.finishRun(run, "error", "Late completion")
				expect(completed).toHaveBeenCalledOnce()
				expect(existsSync(native.fault)).toBe(false)
			} finally {
				stop()
			}
		})
	})
}

for (const phase of ["before", "after"])
	it(`reconciles cold chat recovery ${phase} native reply loss`, async () => {
		const { recoverFileChats } = await import("../chat/recovery")
		const { fixtureMessage, fixtureRunRecord } = await import("../chat/file-test-support")
		const files = new FileChatStore(join(native.root, `cold-chat-${phase}`), `cold-${phase}`, false)
		fixtureSession(files, "chat")
		fixtureMessage(files, "chat", "assistant", normalizeContent("Saved before Core stopped"), 10000, "streaming")
		fixtureRunRecord(files, "cold-run", "Chat chat", "chat", "running", 10000, 10000)
		const before = files.read("chat")!
		fault("chatRun", "recover", phase)
		recoverFileChats(files, 20000)
		const after = files.read("chat")!
		expect(after.messages[0]).toMatchObject({ state: "final", content: before.messages[0].content })
		expect(after.state?.runs?.["cold-run"]).toMatchObject({ status: "interrupted" })
		const saved = readFileSync(files.path("chat"), "utf8")
		recoverFileChats(files, 21000)
		expect(readFileSync(files.path("chat"), "utf8")).toBe(saved)
		expect(existsSync(native.fault)).toBe(false)
	})
