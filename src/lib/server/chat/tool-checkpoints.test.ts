import { chatStore } from "./file-store"
import { fixtureSession, fixtureMessage } from "./file-test-support"

import Database from "better-sqlite3"
import { afterEach, describe, expect, it } from "vitest"
import { ToolJobStore } from "../tools/jobs/store"
import { WorkflowStore } from "../tools/workflows/store"
import { boundedResultText, projectToolResult, resultContextBudget } from "../tools/result-context"
import { readStoredToolResult, materializeToolResult } from "./tool-result-files"
import {
	acknowledgeToolCheckpoints,
	checkpointMessage,
	checkpointPage,
	createToolCheckpoint,
	combineToolCheckpoints,
	reuseAcceptedToolJob,
} from "./tool-checkpoints"
import { assertRequestBudget, boundModelToolMessages } from "./request-budget"

const databases: Database.Database[] = []
afterEach(() => {
	for (const db of databases.splice(0)) db.close()
})
function fixture() {
	const db = new Database(":memory:")
	databases.push(db)
	const store = new ToolJobStore(db)
	let seq = 0
	const create = (name = "action", args: Record<string, unknown> = {}) =>
		store.create({
			name,
			args,
			callId: `call-${seq++}`,
			mode: "wait",
			owner: { userId: "user-1", sessionId: "chat", runId: "original", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
	return { db, store, create }
}

describe("durable bounded tool context", () => {
	it("scopes goal replay to the current goal and releases inspected unknown actions for replacement", () => {
		const { db, store, create } = fixture()
		const args = { prompt: "garden" }
		const old = create("generate_image", args)
		db.prepare("UPDATE tool_jobs SET owner=json_set(owner,'$.goalId','old-goal') WHERE id=?").run(old.id)
		store.finish(old.id, "succeeded", { ok: true, text: "old.png" })
		const goal = { id: "current-goal", resolved_job_ids: [] as string[] }
		expect(reuseAcceptedToolJob(db, [old.id], "chat", "user-1", "generate_image", args, goal)).toBeUndefined()
		const unknown = create("generate_image", args)
		db.prepare("UPDATE tool_jobs SET owner=json_set(owner,'$.goalId',?) WHERE id=?").run(goal.id, unknown.id)
		store.finish(unknown.id, "unknown", { ok: false, text: "Inspect target first" })
		expect(
			reuseAcceptedToolJob(db, [old.id, unknown.id], "chat", "user-1", "generate_image", args, goal)?.text,
		).toContain("not resubmitted")
		goal.resolved_job_ids.push(unknown.id)
		expect(
			reuseAcceptedToolJob(db, [old.id, unknown.id], "chat", "user-1", "generate_image", args, goal),
		).toBeUndefined()
	})
	it("combines restart and background events into one manifest under a small total budget", () => {
		const { db, store, create } = fixture()
		const ids: string[] = []
		for (let i = 0; i < 40; i++) {
			const job = create()
			store.finish(job.id, i % 2 ? "succeeded" : "failed", { ok: !!(i % 2), text: "Saved outcome" })
			ids.push(job.id)
		}
		const first = createToolCheckpoint(db, ids.slice(0, 30), "chat", "user-1")
		const second = createToolCheckpoint(db, ids.slice(20), "chat", "user-1")
		const combined = combineToolCheckpoints(db, [first, second], "chat", "user-1")
		expect(checkpointPage(db, combined, "chat").total).toBe(40)
		expect(Buffer.byteLength(checkpointMessage(db, combined, "chat", 512))).toBeLessThanOrEqual(512)
		expect(checkpointMessage(db, combined, "chat", 512)).toContain(combined)
		expect(() => combineToolCheckpoints(db, [first, second], "other", "user-1")).toThrow("does not belong")
	})
	it("references the originating task without inserting its body into checkpoint data", () => {
		const { db, create } = fixture()
		fixtureSession(chatStore(), "chat")
		fixtureMessage(chatStore(), "chat", "user", "Original task")
		const first = chatStore().messages("chat")[0].id
		fixtureMessage(chatStore(), "chat", "user", "Later unrelated task")

		const job = create()
		db.prepare("UPDATE tool_jobs SET owner=json_set(owner,'$.messageId',?) WHERE id=?").run(first, job.id)
		const id = createToolCheckpoint(db, [job.id], "chat", "user-1")
		expect(checkpointPage(db, id, "chat").task_message_id).toBe(first)
		expect(checkpointMessage(db, id, "chat", 4_000)).not.toContain("Original task")
	})
	it("recovers multi-megabyte results and arguments under one budget without copying output", async () => {
		const { db, store, create } = fixture()
		const huge = "α".repeat(1_500_000)
		const first = create("overview", { huge })
		store.finish(first.id, "succeeded", { ok: true, text: "Fetched overview", data: { huge } })
		const ids = [first.id]
		for (let i = 0; i < 27; i++) {
			const job = create()
			store.finish(job.id, "succeeded", { ok: true, text: "Already completed" })
			ids.push(job.id)
		}
		const id = createToolCheckpoint(db, ids, "chat", "user-1")
		const message = checkpointMessage(db, id, "chat", resultContextBudget(250_000))
		expect(Buffer.byteLength(message)).toBeLessThanOrEqual(resultContextBudget(250_000))
		expect(message).not.toContain(huge)
		expect(db.prepare("SELECT count(*) AS n FROM tool_context_checkpoints").get()).toEqual({ n: 1 })
		const again = createToolCheckpoint(db, ids.toReversed(), "chat", "user-1")
		expect(again).toBe(id)
		acknowledgeToolCheckpoints(db, [message], "resumed")
		expect(checkpointPage(db, id, "chat").previously_presented).toBe(true)
		const raw = db.prepare("SELECT result FROM tool_jobs WHERE id=?").get(first.id) as { result: string }
		expect((JSON.parse(raw.result) as { data: { huge: string } }).data.huge).toBe(huge)
		const materialized = await materializeToolResult(
			{ sessionId: "chat", toolCallId: first.callId, result: raw.result, resultId: `job:${first.id}:result` },
			db,
		)
		expect(materialized.file).toBeNull()
		expect(Buffer.byteLength(materialized.contextResult)).toBeLessThanOrEqual(12_000)
		expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='tool_result_files'").get()).toBeUndefined()
		const page = await readStoredToolResult(`job:${first.id}:result`, "chat", db, "/tmp", 0, 16_000)
		expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(10_976)
		expect(page.data.nextOffset).not.toBeNull()
		expect((await readStoredToolResult(`job:${first.id}:arguments`, "chat", db)).text).toContain("huge")
		await expect(readStoredToolResult(`job:${first.id}:result`, "other", db)).rejects.toThrow("not available")
	})

	it("pages the entire action manifest, prioritizing failures and unknowns", async () => {
		const { db, store, create } = fixture()
		const ids: string[] = []
		for (let i = 0; i < 150; i++) {
			const job = create()
			store.finish(job.id, i === 149 ? "unknown" : "succeeded", { ok: i !== 149, text: "Outcome" })
			ids.push(job.id)
		}
		const id = createToolCheckpoint(db, ids, "chat", "user-1")
		const seen: string[] = []
		let offset = 0
		do {
			const page = await readStoredToolResult(id, "chat", db, "/tmp", offset)
			const data = JSON.parse(page.text) as { jobs: { job_id: string; status: string }[] }
			if (!offset) expect(data.jobs[0].status).toBe("unknown")
			seen.push(...data.jobs.map((job) => job.job_id))
			if (page.data.nextOffset == null) break
			expect(Number(page.data.nextOffset)).toBeGreaterThan(offset)
			offset = Number(page.data.nextOffset)
		} while (offset < ids.length)
		expect(new Set(seen)).toEqual(new Set(ids))
		expect(() => createToolCheckpoint(db, ids, "chat", "another-user")).toThrow("does not belong")
	})

	it("reuses completed and unknown actions with new provider call IDs across restarts", () => {
		const { db, store, create } = fixture()
		const job = create("send", { to: "person", body: "message" })
		store.finish(job.id, "succeeded", { ok: true, text: "Message sent", data: { receipt: "exact-receipt" } })
		for (let i = 0; i < 3; i++)
			expect(
				reuseAcceptedToolJob(db, [job.id], "chat", "user-1", "send", { body: "message", to: "person" }),
			).toMatchObject({ ok: true, data: { receipt: "exact-receipt" }, resultId: `job:${job.id}:result` })
		expect(store.list()).toHaveLength(1)
		expect(reuseAcceptedToolJob(db, [job.id], "chat", "user-1", "send", { body: "different" })).toBeUndefined()
		const unknown = create("charge", { amount: 100 })
		store.finish(unknown.id, "unknown", { ok: false, text: "Disconnected after dispatch" })
		expect(reuseAcceptedToolJob(db, [unknown.id], "chat", "user-1", "charge", { amount: 100 })?.text).toContain(
			"not resubmitted",
		)
	})

	it("retains exact Unicode results through bounded pages and loop references", async () => {
		const { db, create } = fixture()
		const job = create("foreach")
		const workflows = new WorkflowStore(db)
		const result = {
			ok: true,
			text: "Saved",
			data: { output: "😀α漢".repeat(2_000) },
			attachments: [{ assetId: "asset", alt: "saved" }],
		}
		workflows.ensure(job.id, 0)
		workflows.finish(job.id, 0, "succeeded", result)
		const rows = workflows.contextPage(job.id, 0, 100)
		expect(rows[0].result?.ok).toBe(true)
		expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThan(1_024)
		const id = `loop:${job.id}:0:result`
		let full = "",
			offset = 0
		while (true) {
			const page = await readStoredToolResult(id, "chat", db, "/tmp", offset)
			full += page.text
			if (page.data.nextOffset == null) break
			offset = Number(page.data.nextOffset)
		}
		expect(JSON.parse(full)).toEqual(result)
		expect(projectToolResult(result, id, 1_024).data?.result_id).toBe(id)
	})

	it("bounds storage-failure output and identifies oversized essential request components", () => {
		expect(Buffer.byteLength(boundedResultText("x".repeat(3_000_000), undefined, 2_000))).toBeLessThan(2_000)
		const { db, create } = fixture()
		const job = create("send", { body: "x".repeat(30_000) })
		const projected = boundModelToolMessages(
			[
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: job.callId,
							type: "function",
							function: { name: "send", arguments: JSON.stringify(job.args) },
						},
					],
				},
			],
			db,
			"chat",
			1_000,
		)
		expect(JSON.stringify(projected)).toContain(`job:${job.id}:arguments`)
		expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(1_000)
		expect(() => assertRequestBudget([{ role: "system", content: "x".repeat(20_000) }], [], 8_000, 2_000)).toThrow(
			"instructions=",
		)
	})

	it("marks only observed result versions, preserving awareness when a pending action finishes during inference", () => {
		const { db, store, create } = fixture()
		const job = create("pending")
		const id = createToolCheckpoint(db, [job.id], "chat", "user-1")
		const observation = checkpointMessage(db, id, "chat", 4_000)
		const originalVersion = store.get(job.id)!.updatedAt
		store.finish(job.id, "succeeded", { ok: true, text: "Completed later" })
		// Force distinct versions independent of the test machine's clock granularity.
		db.prepare("UPDATE tool_jobs SET updated_at=? WHERE id=?").run(originalVersion + 1, job.id)
		acknowledgeToolCheckpoints(db, [observation], "resumed")
		expect((checkpointPage(db, id, "chat").jobs as { incorporated: number }[])[0].incorporated).toBe(0)
		acknowledgeToolCheckpoints(db, [`Saved result: job:${job.id}:result; version=${originalVersion + 1}.`], "next")
		expect((checkpointPage(db, id, "chat").jobs as { incorporated: number }[])[0].incorporated).toBe(1)
	})
})
