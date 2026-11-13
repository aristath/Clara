import { fixtureIteration } from "./test-support"
import { closeJobFiles } from "../jobs/files"
import { testJobStore, readJobStoreInFreshProcess } from "../jobs/test-support"
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { ToolJobStore } from "../jobs/store"
import { nativeWorkflowFixture } from "./test-support"
import { FileChatStore } from "../../chat/file-store"
import { fixtureRunRecord } from "../../chat/file-test-support"
import { conversationStateQuery } from "../../chat/state-engine"
import { textContent } from "../../../../../apps/clara-ui/src/browser/index.js"
import type { Iteration } from "./store"
import { parseWorkflow } from "./spec"
import { workflowCall } from "./engine"
const substitute = (value: unknown, context: Record<string, unknown>) => workflowCall("substitute", { value, context })
const renderPrompt = (prompt: string, context: Record<string, unknown>) => workflowCall("render", { prompt, context })

const dirs: string[] = []
const signal = new AbortController().signal
function setup(path = ":memory:") {
	const jobs = testJobStore(path)
	const workflow = nativeWorkflowFixture(jobs)
	return { jobs, workflow }
}
function completeWorker(jobs: ToolJobStore, row: Iteration, text = "done") {
	const files = new FileChatStore(jobs.files.chats, "user-1")
	const claim = jobs.files.request<{ run: { runId: string } }>("queuePlan", {
		sessionId: row.sessionId,
		privateEnabled: true,
	}).run
	files.appendMessage(row.sessionId!, "assistant", textContent(text), { requestId: "run:" + claim.runId })
	fixtureRunRecord(files, claim.runId, "Worker", row.sessionId, "done")
	conversationStateQuery("queue", {
		command: "finish",
		directory: jobs.files.chats,
		id: row.queueId,
		runId: claim.runId,
		status: "done",
	})
}
function root(jobs: ToolJobStore, name: string, args: Record<string, unknown>, callId = "root") {
	const job = jobs.create({
		name,
		args,
		callId,
		owner: { userId: "user-1", sessionId: "chat", runId: "parent", profile: "chat", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	jobs.claim(job.id)
	jobs.pending(job.id, [{ kind: "workflow", id: job.id }], { ok: true, text: "accepted" })
	return jobs.get(job.id)!
}
function succeed(jobs: ToolJobStore, id: string, data: Record<string, unknown> = {}) {
	jobs.finish(id, "succeeded", { ok: true, text: "done", data })
}
afterEach(() => {
	vi.restoreAllMocks()
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it("inserts typed item paths recursively and keeps ordinary values intact", () => {
	const context = { item: { id: 12, payload: [true, { a: 3 }] }, index: 2, previous: { data: { cursor: "next" } } }
	expect(
		substitute(
			{
				id: { $loop: "item.id" },
				payload: { $loop: "item.payload" },
				cursor: { $loop: "previous.data.cursor" },
				index: { $loop: "index" },
				literal: "{{item}}",
			},
			context,
		),
	).toEqual({ id: 12, payload: [true, { a: 3 }], cursor: "next", index: 2, literal: "{{item}}" })
	expect(renderPrompt("Process {{item.id}} at {{index}}: {{item.payload}}", context)).toBe(
		'Process 12 at 2: [true,{"a":3}]',
	)
	expect(() => substitute({ $loop: "item.missing" }, context)).toThrow(/Missing loop value/)
})
it.each([
	["foreach", { items: {}, body: { tool: "read_file" } }],
	["foreach", { items: [], body: { tool: "read_file", prompt: "both" } }],
	["foreach", { items: [], concurrency: 0, body: { prompt: "test" } }],
	["foreach", { items: [], concurrency: 65, body: { prompt: "test" } }],
	["foreach", { items: [1, 2], concurrency: 2, body: { prompt: "{{previous}}" } }],
	["repeat", { count: 1.5, body: { prompt: "test" } }],
	["repeat", { until: { path: "data.done", equals: true }, body: { prompt: "test" } }],
	["repeat", { count: 1, until: { path: "data.done", equals: true }, max_iterations: 2, body: { prompt: "test" } }],
	["repeat", { count: 1, interval_seconds: -1, body: { prompt: "test" } }],
	["spawn_clara_agent", { tool: "read_file" }],
])("rejects invalid workflow %s %j before creating any work", (name, args) => {
	expect(() => parseWorkflow(name, args)).toThrow()
})
it("completes an empty foreach without invoking a tool or agent", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "foreach", { items: [], body: { tool: "read_file" } })
	expect(await workflow.poll(job, signal)).toMatchObject({ ok: true, data: { completed: 0, total: 0 } })
	expect(jobs.list()).toHaveLength(1)
})
it("waits for actual tool completion, then processes sequential items with inherited scope", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "foreach", {
		items: [{ id: 4 }, { id: 5 }],
		body: { tool: "some_tool", args: { id: { $loop: "item.id" } } },
	})
	expect(await workflow.poll(job, signal)).toBeNull()
	const first = workflow.iterations.list(job.id)[0]
	expect(jobs.get(first.childId!)).toMatchObject({
		args: { id: 4 },
		owner: { userId: "user-1", profile: "chat", parentJobId: job.id },
	})
	expect(jobs.get(first.childId!)?.owner.sessionId).toBe("chat")
	expect(await workflow.poll(job, signal)).toBeNull()
	expect(workflow.iterations.list(job.id)).toHaveLength(1)
	succeed(jobs, first.childId!)
	expect(await workflow.poll(job, signal)).toBeNull()
	const second = workflow.iterations.list(job.id)[1]
	expect(jobs.get(second.childId!)?.args).toEqual({ id: 5 })
	succeed(jobs, second.childId!)
	expect(await workflow.poll(job, signal)).toMatchObject({
		ok: true,
		data: {
			completed: 2,
			results: [
				{ index: 0, status: "succeeded" },
				{ index: 1, status: "succeeded" },
			],
		},
	})
})
it("bounds foreach concurrency and does not restart already linked children", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "foreach", { items: [1, 2, 3, 4], concurrency: 2, body: { tool: "some_tool" } })
	await workflow.poll(job, signal)
	await workflow.poll(job, signal)
	expect(workflow.iterations.list(job.id)).toHaveLength(2)
	expect(jobs.list()).toHaveLength(3)
	succeed(jobs, workflow.iterations.list(job.id)[0].childId!)
	await workflow.poll(job, signal)
	expect(workflow.iterations.list(job.id)).toHaveLength(3)
	expect(workflow.iterations.list(job.id).filter((row) => row.status === "running")).toHaveLength(2)
})
it.each(["stop", "continue"])(
	"handles failure with on_error=%s and emits only the aggregate parent event",
	async (onError) => {
		const { jobs, workflow } = setup()
		const job = root(jobs, "foreach", { items: [1, 2], on_error: onError, body: { tool: "some_tool" } })
		await workflow.poll(job, signal)
		jobs.finish(workflow.iterations.list(job.id)[0].childId!, "failed", { ok: false, text: "first failed" })
		let result = await workflow.poll(job, signal)
		if (onError === "continue") {
			expect(result).toBeNull()
			succeed(jobs, workflow.iterations.list(job.id)[1].childId!)
			result = await workflow.poll(job, signal)
		}
		expect(result?.ok).toBe(false)
		expect(workflow.iterations.list(job.id)).toHaveLength(onError === "stop" ? 1 : 2)
		expect(jobs.failures()).toHaveLength(0)
		jobs.finish(job.id, "failed", result!)
		jobs.finish(job.id, "failed", result!)
		expect(jobs.failures().map((event) => event.jobId)).toEqual([job.id])
	},
)
it("resumes from disk without repeating completed or uncertain actions", async () => {
	const dir = mkdtempSync(join(tmpdir(), "clara-workflow-"))
	dirs.push(dir)
	const path = join(dir, "jobs")
	const first = setup(path)
	const job = root(first.jobs, "foreach", { items: [1, 2, 3], body: { tool: "mutation" } })
	await first.workflow.poll(job, signal)
	succeed(first.jobs, first.workflow.iterations.list(job.id)[0].childId!)
	await first.workflow.poll(job, signal)
	const secondChild = first.workflow.iterations.list(job.id)[1].childId!
	closeJobFiles(first.jobs.root)
	const saved = readJobStoreInFreshProcess(first.jobs.root)
	expect(saved.jobs).toHaveLength(3)
	expect(saved.checkpoints[job.id]).toHaveLength(2)
	expect(saved.checkpoints[job.id][0].meta).toMatchObject({ index: 0, status: "succeeded" })
	expect(saved.checkpoints[job.id][0].result).toEqual({ ok: true, text: "done", data: {} })
	expect(saved.checkpoints[job.id][1].meta).toMatchObject({ index: 1, status: "running", childId: secondChild })
	const next = setup(path)
	await next.workflow.poll(next.jobs.get(job.id)!, signal)
	expect(next.jobs.list()).toHaveLength(3)
	expect(next.workflow.iterations.list(job.id)[1].childId).toBe(secondChild)
	next.jobs.finish(secondChild, "unknown", { ok: false, text: "Interrupted action", data: { outcomeUnknown: true } })
	expect(await next.workflow.poll(next.jobs.get(job.id)!, signal)).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true },
	})
	expect(next.jobs.list()).toHaveLength(3)
})
it.each([
	["foreach", { items: [1], body: { tool: "some_tool" } }],
	["repeat", { count: 1, body: { prompt: "do the work" } }],
	["spawn_clara_agent", { prompt: "do the work" }],
])("resumes an unlinked final checkpoint for %s after reopening the database", async (name, args) => {
	const dir = mkdtempSync(join(tmpdir(), "clara-workflow-queued-"))
	dirs.push(dir)
	const path = join(dir, "jobs")
	const first = setup(path)
	const job = root(first.jobs, name, args)
	fixtureIteration(first.jobs, job.id, 0)
	closeJobFiles(first.jobs.root)
	const saved = readJobStoreInFreshProcess(first.jobs.root).checkpoints[job.id]
	expect(saved).toHaveLength(1)
	expect(saved[0].meta).toMatchObject({ index: 0, status: "queued", childId: null, sessionId: null })
	expect(saved[0].result).toBeNull()
	const next = setup(path)
	expect(await next.workflow.poll(next.jobs.get(job.id)!, signal)).toBeNull()
	const row = next.workflow.iterations.list(job.id)[0]
	expect(row.status).toBe("running")
	if (row.childId) succeed(next.jobs, row.childId)
	else completeWorker(next.jobs, row)
	expect(await next.workflow.poll(next.jobs.get(job.id)!, signal)).toMatchObject({ ok: true })
	expect(next.workflow.iterations.list(job.id)[0].status).toBe("succeeded")
})
it.each(["foreach", "repeat"])("starts the queued final slot of %s without replaying completed work", async (name) => {
	const { jobs, workflow } = setup()
	const job = root(jobs, name, {
		...(name === "foreach" ? { items: [1, 2] } : { count: 2 }),
		body: { tool: "some_tool", args: { index: { $loop: "index" } } },
	})
	await workflow.poll(job, signal)
	const firstChild = workflow.iterations.list(job.id)[0].childId!
	succeed(jobs, firstChild)
	fixtureIteration(jobs, job.id, 0, "succeeded", jobs.get(firstChild)!.result)
	fixtureIteration(jobs, job.id, 1)
	expect(await workflow.poll(job, signal)).toBeNull()
	const secondChild = workflow.iterations.list(job.id)[1].childId!
	expect(jobs.get(secondChild)?.args).toEqual({ index: 1 })
	expect(jobs.list()).toHaveLength(3)
	succeed(jobs, secondChild)
	expect(await workflow.poll(job, signal)).toMatchObject({ ok: true, data: { completed: 2 } })
})
it("does not start a recovered queued checkpoint after cancellation", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "repeat", { count: 1, body: { tool: "some_tool" } })
	fixtureIteration(jobs, job.id, 0)
	jobs.requestCancellation(job.id)
	expect(await workflow.poll(jobs.get(job.id)!, signal)).toMatchObject({ ok: false, data: { cancelled: true } })
	expect(jobs.list()).toHaveLength(1)
	expect(workflow.iterations.list(job.id)[0]).toMatchObject({
		status: "cancelled",
		result: { data: { skipped: true } },
	})
})
it("repeats a fixed count and feeds each result into the next iteration", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "repeat", {
		count: 3,
		body: { tool: "some_tool", args: { index: { $loop: "index" }, previous: { $loop: "previous" } } },
	})
	for (let i = 0; i < 3; i++) {
		await workflow.poll(job, signal)
		const child = jobs.get(workflow.iterations.list(job.id)[i].childId!)!
		expect(child.args.index).toBe(i)
		expect(child.args.previous).toEqual(i === 0 ? null : { ok: true, text: "done", data: { i: i - 1 } })
		succeed(jobs, child.id, { i })
	}
	expect(await workflow.poll(job, signal)).toMatchObject({ ok: true, data: { completed: 3 } })
})
it.each([true, false])("terminates repeat on condition or reports exhaustion (met=%s)", async (met) => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "repeat", {
		until: { path: "data.done", equals: true },
		max_iterations: 3,
		body: { tool: "some_tool" },
	})
	for (let i = 0; i < (met ? 2 : 3); i++) {
		await workflow.poll(job, signal)
		succeed(jobs, workflow.iterations.list(job.id)[i].childId!, { done: met && i === 1 })
	}
	expect(await workflow.poll(job, signal)).toMatchObject({
		ok: met,
		data: { completed: met ? 2 : 3, condition_met: met },
	})
})
it("persists the repeat delay relative to completed work rather than sleeping in a worker", async () => {
	let now = 1000
	vi.spyOn(Date, "now").mockImplementation(() => now)
	const { jobs, workflow } = setup()
	const job = root(jobs, "repeat", { count: 2, interval_seconds: 10, body: { tool: "some_tool" } })
	await workflow.poll(job, signal)
	succeed(jobs, workflow.iterations.list(job.id)[0].childId!)
	await workflow.poll(job, signal)
	now = 10999
	await workflow.poll(job, signal)
	expect(workflow.iterations.list(job.id)).toHaveLength(1)
	now = 11000
	await workflow.poll(job, signal)
	expect(workflow.iterations.list(job.id)).toHaveLength(2)
})
it("waits for a tool-capable agent result and checkpoints its queue link once", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "spawn_clara_agent", { prompt: "use tools", system_prompt: "custom instructions" })
	await workflow.poll(job, signal)
	const first = workflow.iterations.list(job.id)[0]
	await workflow.poll(job, signal)
	expect(workflow.iterations.list(job.id)).toEqual([first])
	expect(first).toMatchObject({ sessionId: "system_worker_" + job.id + "_0", status: "running" })
	completeWorker(jobs, first, "actual result")
	expect(await workflow.poll(job, signal)).toMatchObject({ ok: true, text: "actual result" })
})
it("cancels without admitting new iterations and waits for in-flight outcomes", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "foreach", { items: [1, 2], body: { tool: "some_tool" } })
	await workflow.poll(job, signal)
	jobs.requestCancellation(job.id)
	expect(await workflow.poll(jobs.get(job.id)!, signal)).toBeNull()
	expect(workflow.iterations.list(job.id)).toHaveLength(1)
	succeed(jobs, workflow.iterations.list(job.id)[0].childId!)
	expect(await workflow.poll(jobs.get(job.id)!, signal)).toMatchObject({ ok: false, data: { cancelled: true } })
})
it("rejects ancestor dependencies instead of leaving an iteration permanently queued", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "repeat", { count: 1, body: { tool: "some_tool" } })
	job.args.body = { tool: "some_tool", args: { _execution: { depends_on: [job.id] } } }
	jobs.saveCheckpoint(job.id, { "args.json": job.args })
	await workflow.poll(job, signal)
	expect(await workflow.poll(job, signal)).toMatchObject({ ok: false })
	expect(workflow.iterations.list(job.id)[0].result?.text).toContain("ancestor")
	expect(jobs.list()).toHaveLength(1)
})

it("marks unstarted slots skipped after admission fails without counting them as attempted failures", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "foreach", {
		items: [1, 2, 3],
		concurrency: 3,
		body: { tool: "some_tool", args: { value: { $loop: "item.missing" } } },
	})
	await workflow.poll(job, signal)
	expect(await workflow.poll(job, signal)).toMatchObject({ ok: false, data: { completed: 1, failed: 1 } })
	expect(workflow.iterations.list(job.id).map((row) => row.status)).toEqual(["failed", "cancelled", "cancelled"])
})

it("reports an early conditional-repeat failure without claiming the limit was exhausted", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "repeat", {
		until: { path: "data.done", equals: true },
		max_iterations: 5,
		body: { tool: "some_tool" },
	})
	await workflow.poll(job, signal)
	jobs.finish(workflow.iterations.list(job.id)[0].childId!, "failed", { ok: false, text: "iteration failed" })
	expect((await workflow.poll(job, signal))?.text).toBe("Loop completed with unsuccessful iterations.")
})

it("preserves reasoning choices in spawn_clara_agent and prompt loop specifications", () => {
	expect(parseWorkflow("spawn_clara_agent", { prompt: "Task", reasoning_effort: "medium" }).body).toEqual({
		prompt: "Task",
		reasoning_effort: "medium",
	})
	for (const name of ["foreach", "repeat"]) {
		const args = name === "foreach" ? { items: [1] } : { count: 2 }
		expect(parseWorkflow(name, { ...args, body: { prompt: "Task", reasoning_effort: "xhigh" } }).body).toEqual({
			prompt: "Task",
			reasoning_effort: "xhigh",
		})
	}
	for (const value of [12, {}, ""])
		expect(() => parseWorkflow("spawn_clara_agent", { prompt: "Task", reasoning_effort: value })).toThrow()
})

it("relinks an admitted child after interruption without creating another execution", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "foreach", { items: [1], body: { tool: "mutation" } })
	fixtureIteration(jobs, job.id, 0)
	const child = jobs.create({
		name: "mutation",
		args: {},
		callId: "iteration:0",
		owner: { ...job.owner, runId: job.id, messageId: undefined, parentJobId: job.id, parentIteration: 0 },
		resources: [],
		dependencies: [],
	})
	jobs.finish(child.id, "succeeded", { ok: true, text: "Already completed" })
	await workflow.poll(job, signal)
	expect(workflow.iterations.list(job.id)[0].childId).toBe(child.id)
	expect(jobs.list()).toHaveLength(2)
	expect(await workflow.poll(jobs.get(job.id)!, signal)).toMatchObject({ ok: true })
})

it("runs independent MAGI reviews sequentially, then sends their complete responses to the aggregator", async () => {
	const { jobs, workflow } = setup()
	const prompt = "Full proposal {{item}} with original metadata"
	const job = root(jobs, "consult_magi", { prompt, reasoning_effort: "xhigh" })
	const names = ["magi-melchior", "magi-balthasar", "magi-caspar", "magi"]
	const responses = [
		"Complete analysis one.\nVOTE: approve\nREASONING: Evidence is intact.",
		"Complete analysis two.\nVOTE: reject\nREASONING: A source detail was lost.",
		"Complete analysis three.\nVOTE: approve\nREASONING: The organization is coherent.",
	]
	for (const [index, name] of names.entries()) {
		await workflow.poll(job, signal)
		const rows = workflow.iterations.list(job.id)
		expect(rows).toHaveLength(index + 1)
		const child = jobs.get(rows[index].childId!)!
		expect(child.name).toBe("spawn_agent")
		expect(child.args.agent).toBe(name)
		expect(child.args.reasoning_effort).toBe("xhigh")
		if (index < 3) expect(child.args.prompt).toBe(prompt)
		else
			expect(JSON.parse(String(child.args.prompt))).toEqual({
				reviews: names.slice(0, 3).map((agent, i) => ({ agent, response: responses[i] })),
			})
		jobs.finish(child.id, "succeeded", {
			ok: true,
			text: index < 3 ? responses[index] : "CONSENSUS: approve\nTALLY: 2/3\nDISSENT: A source detail was lost.",
		})
	}
	const resumed = nativeWorkflowFixture(jobs)
	expect(await resumed.poll(job, signal)).toMatchObject({ ok: true, data: { decision: "approve" } })
	expect(jobs.children(job.id)).toHaveLength(4)
})
it.each(["unreadable vote", "VOTE: maybe\nREASONING: Uncertain."])(
	"retains an incomplete MAGI review without inventing a vote (%s)",
	async (text) => {
		const { jobs, workflow } = setup()
		const job = root(jobs, "consult_magi", { prompt: "Full proposal" })
		for (let index = 0; index < 3; index++) {
			await workflow.poll(job, signal)
			const row = workflow.iterations.list(job.id)[index]
			jobs.finish(row.childId!, "succeeded", {
				ok: true,
				text: index === 1 ? text : "VOTE: approve\nREASONING: Sound.",
			})
		}
		expect(await workflow.poll(job, signal)).toMatchObject({ ok: false, data: { decision: "error" } })
		expect(workflow.iterations.list(job.id)).toHaveLength(3)
	},
)
it("does not accept an aggregator verdict that contradicts the saved votes", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "consult_magi", { prompt: "Proposal" })
	for (let index = 0; index < 4; index++) {
		await workflow.poll(job, signal)
		const row = workflow.iterations.list(job.id)[index]
		jobs.finish(row.childId!, "succeeded", {
			ok: true,
			text: index === 3 ? "CONSENSUS: approve\nTALLY: 3/3" : "VOTE: reject\nREASONING: Unsound.",
		})
	}
	const outcome = await workflow.poll(job, signal)
	expect(outcome?.ok).toBe(false)
	expect(outcome?.text).toContain("did not match")
})

it("resumes MAGI after an intermediate checkpoint without rerunning completed reviewers", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "consult_magi", { prompt: "Unmodified complete source" })
	await workflow.poll(job, signal)
	const first = workflow.iterations.list(job.id)[0]
	jobs.finish(first.childId!, "succeeded", {
		ok: true,
		text: "VOTE: APPROVE\r\nREASONING: Original details retained.",
	})
	const resumed = nativeWorkflowFixture(jobs)
	await resumed.poll(job, signal)
	const rows = resumed.iterations.list(job.id)
	expect(rows).toHaveLength(2)
	expect(rows[0].result?.text).toContain("Original details retained.")
	expect(rows[0].childId).toBe(first.childId)
	expect(jobs.get(rows[1].childId!)?.args).toMatchObject({
		agent: "magi-balthasar",
		prompt: "Unmodified complete source",
	})
	expect(jobs.children(job.id)).toHaveLength(2)
})
it("preserves a failed MAGI reviewer without interpreting the failure as a vote", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "consult_magi", { prompt: "Source" })
	for (let index = 0; index < 3; index++) {
		await workflow.poll(job, signal)
		const row = workflow.iterations.list(job.id)[index]
		jobs.finish(row.childId!, index === 0 ? "failed" : "succeeded", {
			ok: index !== 0,
			text: index === 0 ? "Model temporarily unavailable" : "VOTE: approve\nREASONING: Sound.",
		})
	}
	const outcome = await workflow.poll(job, signal)
	expect(outcome).toMatchObject({ ok: false, data: { decision: "error" } })
	expect(outcome?.text).toContain("Model temporarily unavailable")
	expect(workflow.iterations.list(job.id)).toHaveLength(3)
})

it("preserves a missing worker completion record and resumes after repair without another admission", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "spawn_clara_agent", { prompt: "Saved worker" })
	await workflow.poll(job, signal)
	const row = workflow.iterations.list(job.id)[0]
	completeWorker(jobs, row, "Saved response")
	const files = new FileChatStore(jobs.files.chats, "user-1")
	let saved: unknown
	files.update(row.sessionId!, (chat) => {
		saved = chat.state!.runs
		chat.state!.runs = {}
	})
	const before = files.read(row.sessionId!)
	await expect(workflow.poll(jobs.get(job.id)!, signal)).rejects.toThrow("completion record is unavailable")
	expect(files.read(row.sessionId!)).toEqual(before)
	expect(workflow.iterations.list(job.id)[0].status).toBe("running")
	files.update(row.sessionId!, (chat) => {
		chat.state!.runs = saved as NonNullable<typeof chat.state>["runs"]
	})
	expect(await workflow.poll(jobs.get(job.id)!, signal)).toMatchObject({ ok: true, text: "Saved response" })
	expect(workflow.iterations.list(job.id)).toHaveLength(1)
})
it.each([{ value: [1, true] }, { value: "A😀" }, { value: 3 }, { value: false }])(
	"preserves object-rest arguments after typed root substitution $value",
	async ({ value }) => {
		const { jobs, workflow } = setup()
		const job = root(jobs, "foreach", { items: [value], body: { tool: "fixture", args: { $loop: "item" } } })
		await workflow.poll(job, signal)
		expect(jobs.children(job.id)[0].args).toEqual({ ...Object(value) })
	},
)

it("defers a missing accepted worker at the unlinked checkpoint and relinks only the saved receipt after repair", async () => {
	const { jobs, workflow } = setup()
	const job = root(jobs, "spawn_clara_agent", { prompt: "Accepted once" })
	await workflow.poll(job, signal)
	const row = workflow.iterations.list(job.id)[0]
	const files = new FileChatStore(jobs.files.chats, "user-1")
	const path = files.path(row.sessionId!)
	const source = readFileSync(path)
	jobs.saveCheckpoint(job.id, {
		"iterations/0/meta.json": {
			index: 0,
			status: "queued",
			childId: null,
			sessionId: null,
			queueId: null,
			hasResult: false,
			resultPreview: null,
			updatedAt: Date.now(),
		},
	})
	rmSync(path)
	await expect(workflow.poll(jobs.get(job.id)!, signal)).rejects.toThrow(
		"Accepted worker conversation is unavailable",
	)
	expect(files.read(row.sessionId!)).toBeNull()
	writeFileSync(path, source)
	await workflow.poll(jobs.get(job.id)!, signal)
	expect(workflow.iterations.list(job.id)[0]).toMatchObject({
		sessionId: row.sessionId,
		queueId: row.queueId,
		status: "running",
	})
	completeWorker(jobs, row, "Only once")
	expect(await workflow.poll(jobs.get(job.id)!, signal)).toMatchObject({ ok: true, text: "Only once" })
})
