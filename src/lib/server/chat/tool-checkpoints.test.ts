import { testJobStore, patchJob } from "../tools/jobs/test-support"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureMessage } from "./file-test-support"

import { fixtureQueueRecord } from "./file-test-support"
import { readCheckpointRecord, removeCheckpointRecord } from "./file-test-support"
import { createHash } from "node:crypto"

import { afterEach, describe, expect, it, vi } from "vitest"
import { fixtureIteration } from "../tools/workflows/test-support"
import { WorkflowStore } from "../tools/workflows/store"
import { boundedResultText, projectToolResult, resultContextBudget } from "../tools/result-context"
import { readStoredToolResult, materializeToolResult } from "./tool-result-test-support"
import { acknowledgeToolCheckpoints, reuseAcceptedToolJob } from "./tool-checkpoints"
import {
	createToolCheckpoint,
	pruneToolCheckpoints,
	checkpointPage,
	checkpointMessage,
	combineToolCheckpoints,
} from "./tool-result-test-support"
import { assertRequestBudget, boundModelToolMessages } from "./request-budget"

function fixture() {
	if (!chatStore().read("chat")) fixtureSession(chatStore(), "chat")
	const store = testJobStore()
	let seq = 0
	const create = (name = "action", args: Record<string, unknown> = {}) =>
		store.create({
			name,
			args,
			callId: `call-${seq++}`,
			owner: { userId: "user-1", sessionId: "chat", runId: "original", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
	return { store, create }
}

afterEach(() => {
	for (const id of ["chat", "other"]) if (chatStore().read(id)) chatStore().delete(id)
})

describe("durable bounded tool context", () => {
	it("retains checkpoints for archived results through cleanup and acknowledgement", () => {
		const { store, create } = fixture()
		const job = create()
		store.finish(job.id, "succeeded", { ok: true, text: "Already completed" })
		store.markDelivered(job.id)
		expect(store.files.get(job.id)?.archived).toBe(true)
		const id = createToolCheckpoint(store, [job.id], "chat", "user-1")
		const message = checkpointMessage(store, id, "chat", 4_000)
		pruneToolCheckpoints(store)
		expect(() => checkpointPage(store, id, "chat")).not.toThrow()
		expect(() => acknowledgeToolCheckpoints(store, "chat", [message])).not.toThrow()
		expect(checkpointPage(store, id, "chat")).toMatchObject({ total: 1, previously_presented: true })
	})
	it("recovers a missing checkpoint from its saved transcript without replaying archived jobs", () => {
		const { store, create } = fixture()
		const job = create()
		store.finish(job.id, "failed", { ok: false, text: "Saved failure" })
		store.markDelivered(job.id)
		const inventory = store.listMetadata().map((row) => [row.id, row.status])
		const id = createToolCheckpoint(store, [job.id], "chat", "user-1")
		fixtureMessage(chatStore(), "chat", "assistant", {
			version: 2,
			parts: [
				{
					type: "tool_result",
					id,
					name: "runtime_checkpoint",
					result: checkpointMessage(store, id, "chat", 4_000),
				},
			],
		})
		removeCheckpointRecord(id, "chat", chatStore().directory)
		expect(checkpointPage(store, id, "chat")).toMatchObject({ total: 1, counts: { failed: 1 } })
		pruneToolCheckpoints(store)
		expect(checkpointPage(store, id, "chat").total).toBe(1)
		expect(store.files.get(job.id)?.archived).toBe(true)
		expect(store.listMetadata().map((row) => [row.id, row.status])).toEqual(inventory)
	})
	it("recovers a paged checkpoint from the durable queue's complete accepted job IDs", () => {
		const { store, create } = fixture()
		const ids = Array.from({ length: 4 }, () => {
			const job = create()
			store.finish(job.id, "succeeded", { ok: true, text: "Completed" })
			return job.id
		})
		const id = createToolCheckpoint(store, ids, "chat", "user-1")
		const message = checkpointMessage(store, id, "chat", 1_000)
		const page = JSON.parse(message.split("\n").slice(1).join("\n")) as { jobs: unknown[] }
		expect(page.jobs.length).toBeLessThan(ids.length)
		removeCheckpointRecord(id, "chat", chatStore().directory)
		expect(() => acknowledgeToolCheckpoints(store, "chat", [message])).toThrow("not available")
		fixtureQueueRecord({
			request_id: "checkpoint-recovery",
			session_id: "chat",
			content: JSON.stringify({ version: 2, parts: [{ type: "text", text: "Continue" }] }),
			options: JSON.stringify({ resumeJobIds: [...ids.toReversed(), ids[0]] }),
			status: "failed",
			message_id: null,
			run_id: null,
			error: "Checkpoint missing",
			created_at: Date.now(),
		})
		expect(checkpointPage(store, id, "chat").total).toBe(ids.length)
	})
	it("recovers a checkpoint removed while the model was reading its observation", () => {
		const { store, create } = fixture()
		const job = create()
		const id = createToolCheckpoint(store, [job.id], "chat", "user-1")
		const message = checkpointMessage(store, id, "chat", 4_000)
		removeCheckpointRecord(id, "chat", chatStore().directory)
		acknowledgeToolCheckpoints(store, "chat", [message])
		expect(checkpointPage(store, id, "chat").previously_presented).toBe(true)
		fixtureSession(chatStore(), "other")
		removeCheckpointRecord(id, "chat", chatStore().directory)
		expect(() => acknowledgeToolCheckpoints(store, "other", [message])).toThrow("not available")
		expect(() => checkpointPage(store, id, "chat")).toThrow("not available")
	})
	it("rejects recovery references to another user's jobs without reading their payloads", () => {
		const { store } = fixture()
		const job = store.create({
			name: "foreign",
			args: {},
			callId: "foreign-call",
			owner: { userId: "other", sessionId: "chat", runId: "foreign", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		const id = `checkpoint:${createHash("sha256")
			.update(JSON.stringify(["chat", [job.id]]))
			.digest("hex")}`
		const message = `Runtime tool checkpoint ${id}\n${JSON.stringify({ checkpoint_id: id, jobs: [{ job_id: job.id }] })}`
		const result = vi.spyOn(store, "getResult").mockImplementation(() => {
			throw new Error("Payload must not be read")
		})
		const args = vi.spyOn(store, "getArguments").mockImplementation(() => {
			throw new Error("Payload must not be read")
		})
		expect(() => acknowledgeToolCheckpoints(store, "chat", [message])).toThrow("does not belong")
		expect(readCheckpointRecord(id, chatStore().directory)).toBeNull()
		expect(result).not.toHaveBeenCalled()
		expect(args).not.toHaveBeenCalled()
	})
	it("combines restart and background events into one manifest under a small total budget", () => {
		const { store, create } = fixture()
		const ids: string[] = []
		for (let i = 0; i < 40; i++) {
			const job = create()
			store.finish(job.id, i % 2 ? "succeeded" : "failed", { ok: !!(i % 2), text: "Saved outcome" })
			ids.push(job.id)
		}
		const first = createToolCheckpoint(store, ids.slice(0, 30), "chat", "user-1")
		const second = createToolCheckpoint(store, ids.slice(20), "chat", "user-1")
		const combined = combineToolCheckpoints(store, [first, second], "chat", "user-1")
		expect(checkpointPage(store, combined, "chat").total).toBe(40)
		expect(Buffer.byteLength(checkpointMessage(store, combined, "chat", 512))).toBeLessThanOrEqual(512)
		expect(checkpointMessage(store, combined, "chat", 512)).toContain(combined)
		expect(() => combineToolCheckpoints(store, [first, second], "other", "user-1")).toThrow("does not belong")
	})
	it("references the originating task without inserting its body into checkpoint data", () => {
		const { store, create } = fixture()
		if (!chatStore().read("chat")) fixtureSession(chatStore(), "chat")
		fixtureMessage(chatStore(), "chat", "user", "Original task")
		const first = chatStore().messages("chat")[0].id
		fixtureMessage(chatStore(), "chat", "user", "Later unrelated task")

		const job = create()
		patchJob(store, job.id, { owner: { ...job.owner, messageId: first } })
		const id = createToolCheckpoint(store, [job.id], "chat", "user-1")
		expect(checkpointPage(store, id, "chat").task_message_id).toBe(first)
		expect(checkpointMessage(store, id, "chat", 4_000)).not.toContain("Original task")
	})
	it("recovers multi-megabyte results and arguments under one budget without copying output", async () => {
		const { store, create } = fixture()
		const huge = "α".repeat(1_500_000)
		const first = create("overview", { huge })
		store.finish(first.id, "succeeded", { ok: true, text: "Fetched overview", data: { huge } })
		const ids = [first.id]
		for (let i = 0; i < 27; i++) {
			const job = create()
			store.finish(job.id, "succeeded", { ok: true, text: "Already completed" })
			ids.push(job.id)
		}
		const id = createToolCheckpoint(store, ids, "chat", "user-1")
		const message = checkpointMessage(store, id, "chat", resultContextBudget(250_000))
		expect(Buffer.byteLength(message)).toBeLessThanOrEqual(resultContextBudget(250_000))
		expect(message).not.toContain(huge)
		const again = createToolCheckpoint(store, ids.toReversed(), "chat", "user-1")
		expect(again).toBe(id)
		acknowledgeToolCheckpoints(store, "chat", [message])
		expect(checkpointPage(store, id, "chat").previously_presented).toBe(true)
		const raw = { result: JSON.stringify(store.getResult(first.id)) }
		expect((JSON.parse(raw.result) as { data: { huge: string } }).data.huge).toBe(huge)
		const materialized = materializeToolResult({
			sessionId: "chat",
			toolCallId: first.callId,
			result: raw.result,
			resultId: `job:${first.id}:result`,
		})
		expect(materialized.file).toBeNull()
		expect(Buffer.byteLength(materialized.contextResult)).toBeLessThanOrEqual(12_000)
		const page = await readStoredToolResult(`job:${first.id}:result`, "chat", store, "/tmp", 0, 16_000)
		expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(10_976)
		expect(page.data.nextOffset).not.toBeNull()
		expect((await readStoredToolResult(`job:${first.id}:arguments`, "chat", store)).text).toContain("huge")
		await expect(readStoredToolResult(`job:${first.id}:result`, "other", store)).rejects.toThrow("not available")
	}, 30_000) // Includes repeated Go I/O for multi-megabyte durable inputs/results.

	it("pages the entire action manifest, prioritizing failures and unknowns", async () => {
		const { store, create } = fixture()
		const ids: string[] = []
		for (let i = 0; i < 150; i++) {
			const job = create()
			store.finish(job.id, i === 149 ? "unknown" : "succeeded", { ok: i !== 149, text: "Outcome" })
			ids.push(job.id)
		}
		const id = createToolCheckpoint(store, ids, "chat", "user-1")
		const seen: string[] = []
		let offset = 0
		do {
			const page = await readStoredToolResult(id, "chat", store, "/tmp", offset)
			const data = JSON.parse(page.text) as { jobs: { job_id: string; status: string }[] }
			if (!offset) expect(data.jobs[0].status).toBe("unknown")
			seen.push(...data.jobs.map((job) => job.job_id))
			if (page.data.nextOffset == null) break
			expect(Number(page.data.nextOffset)).toBeGreaterThan(offset)
			offset = Number(page.data.nextOffset)
		} while (offset < ids.length)
		expect(new Set(seen)).toEqual(new Set(ids))
		expect(() => createToolCheckpoint(store, ids, "chat", "another-user")).toThrow("does not belong")
	}, 30_000) // Includes durable setup and paging for 150 accepted actions.

	it("reuses completed and unknown actions with new provider call IDs across restarts", () => {
		const { store, create } = fixture()
		const job = create("send", { to: "person", body: "message" })
		store.finish(job.id, "succeeded", { ok: true, text: "Message sent", data: { receipt: "exact-receipt" } })
		for (let i = 0; i < 3; i++)
			expect(
				reuseAcceptedToolJob(store, [job.id], "chat", "user-1", "send", { body: "message", to: "person" }),
			).toMatchObject({ ok: true, data: { receipt: "exact-receipt" } })
		expect(store.list()).toHaveLength(1)
		expect(reuseAcceptedToolJob(store, [job.id], "chat", "user-1", "send", { body: "different" })).toBeUndefined()
		const unknown = create("charge", { amount: 100 })
		store.finish(unknown.id, "unknown", { ok: false, text: "Disconnected after dispatch" })
		expect(reuseAcceptedToolJob(store, [unknown.id], "chat", "user-1", "charge", { amount: 100 })?.text).toContain(
			"not resubmitted",
		)
	})

	it("retains exact Unicode results through bounded pages and loop references", async () => {
		const { store, create } = fixture()
		const job = create("foreach")
		const workflows = new WorkflowStore(store)
		const result = {
			ok: true,
			text: "Saved",
			data: { output: "😀α漢".repeat(2_000) },
			attachments: [{ assetId: "asset", alt: "saved" }],
		}
		fixtureIteration(store, job.id, 0, "succeeded", result)
		const rows = workflows.contextPage(job.id, 0, 100)
		expect(rows[0].result?.ok).toBe(true)
		expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThan(1_024)
		const id = `loop:${job.id}:0:result`
		let full = "",
			offset = 0
		while (true) {
			const page = await readStoredToolResult(id, "chat", store, "/tmp", offset)
			full += page.text
			if (page.data.nextOffset == null) break
			offset = Number(page.data.nextOffset)
		}
		expect(JSON.parse(full)).toEqual(result)
		expect(projectToolResult(result, id, 1_024).data?.result_id).toBe(id)
	})

	it("bounds storage-failure output and identifies oversized essential request components", () => {
		expect(Buffer.byteLength(boundedResultText("x".repeat(3_000_000), undefined, 2_000))).toBeLessThan(2_000)
		const { store, create } = fixture()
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
			store,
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
		const { store, create } = fixture()
		const job = create("pending")
		const id = createToolCheckpoint(store, [job.id], "chat", "user-1")
		const observation = checkpointMessage(store, id, "chat", 4_000)
		const originalVersion = store.get(job.id)!.updatedAt
		store.finish(job.id, "succeeded", { ok: true, text: "Completed later" })
		// Force distinct versions independent of the test machine's clock granularity.
		patchJob(store, job.id, { updatedAt: originalVersion + 1 })
		acknowledgeToolCheckpoints(store, "chat", [observation])
		expect((checkpointPage(store, id, "chat").jobs as { incorporated: number }[])[0].incorporated).toBe(0)
		acknowledgeToolCheckpoints(store, "chat", [checkpointMessage(store, id, "chat", 4_000)])
		expect((checkpointPage(store, id, "chat").jobs as { incorporated: number }[])[0].incorporated).toBe(1)
	})
})
