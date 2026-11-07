import { randomUUID, createHash } from "node:crypto"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { expect, it } from "vitest"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
import { materializeToolResult, readStoredToolResult } from "$lib/server/chat/tool-result-test-support"
import { createToolCheckpoint } from "$lib/server/chat/tool-result-test-support"
import { CLARA_DIR } from "$lib/server/core/paths"
import { runWithUserContext } from "$lib/server/core/users"
import { domainTransport, executionHostIdentity } from "$lib/server/core/domain-client"
import predecessor from "../../packages/core/domains/testdata/loop-reader-integration-predecessor.json"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { fixtureIteration } from "$lib/server/tools/workflows/test-support"
import type { ToolResult } from "$lib/server/tools/types"
import { enableTestCoreEffects, restartTestCoreOwner } from "./test-core-owner"

interface Reply {
	result?: ToolResult
	error?: string
	retryable?: boolean
	next?: Record<string, unknown>
}
function request(name: string, args: Record<string, unknown>, context: Record<string, unknown> = {}) {
	return {
		domain: "tool-invoke",
		op: name,
		user: "reader-fixture",
		executionHost: executionHostIdentity,
		callId: randomUUID(),
		args,
		context: { sessionId: "chat", ...context },
	}
}
async function invoke(input: Record<string, unknown>) {
	const reply = await domainTransport.async<Reply>(input)
	expect(reply.error).toBeUndefined()
	expect(reply.next?.completed).toBeDefined()
	return reply
}
async function acknowledge(input: ReturnType<typeof request>) {
	await domainTransport.async({ ...input, context: { ...input.context, acknowledged: true } })
}

it("preserves original loop paging and exact iteration output after delivery and Core loss", async () => {
	await runWithUserContext("reader-fixture", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		fixtureSession(chatStore(), "chat")
		const jobs = getToolJobStore()
		const job = jobs.create({
			name: "foreach",
			callId: "loop-source",
			args: {},
			owner: { userId: "reader-fixture", runId: "original", sessionId: "chat", workspace: "/tmp" },
			resources: [],
			dependencies: [],
		})
		const original = { ok: true, text: "Original 🐾α".repeat(150), data: { values: [0, false, "literal"] } }
		for (let index = 0; index < 30; index++) fixtureIteration(jobs, job.id, index, "succeeded", original)
		jobs.finish(job.id, "succeeded", { ok: true, text: "Original accepted loop" })
		jobs.markDelivered(job.id)
		const replacement = await restartTestCoreOwner()
		expect(replacement.after).toBeDefined()
		expect(replacement.after).not.toBe(replacement.before)
		expect(jobs.getMetadata(job.id)?.deliveredAt).toBeTypeOf("number")
		const checkpoint = createToolCheckpoint(jobs, [job.id], "chat", "reader-fixture")
		for (const result_id of [
			`job:${job.id}:result`,
			`job:${job.id}:arguments`,
			`job:${job.id}:record`,
			checkpoint,
		]) {
			const args = { result_id }
			const expected = await readStoredToolResult(result_id, "chat")
			const initial = request("read_tool_result", args)
			expect((await invoke(initial)).result).toEqual(expected)
			await acknowledge(initial)
		}
		for (const modelFacing of [false, true]) {
			const args = { job_id: job.id, offset: 1, limit: 29 }
			const initial = request("loop_results", args, { modelFacing })
			const reply = await invoke(initial)
			const hash = createHash("sha256")
				.update(
					JSON.stringify(reply.result, (key, value: unknown) => (key === "updatedAt" ? 0 : value)).replaceAll(
						job.id,
						"$job",
					),
				)
				.digest("hex")
			expect(hash).toBe(predecessor.hashes[modelFacing ? "true" : "false"])
			const rows = reply.result!.data!.iterations as { result_id: string }[]
			expect(rows.length).toBeGreaterThan(0)
			if (modelFacing) {
				expect(rows.length).toBeLessThan(29)
				expect(reply.result!.data!.next_offset).toBe(1 + rows.length)
			}
			const read = request("read_tool_result", { result_id: rows[0].result_id, max_chars: "16000" })
			const exact = await invoke(read)
			expect(JSON.parse(exact.result!.text)).toEqual(original)
			await acknowledge(read)
			await acknowledge(initial)
		}
		const denied = await domainTransport.async<Reply>(
			request("read_tool_result", { result_id: `loop:${job.id}:1:result` }, { sessionId: "another-chat" }),
		)
		expect(denied.result).toBeUndefined()
		expect(denied.error).toContain("not available in this session")
	})
})

it("preserves saved-result Unicode paging and the caller's byte budget", async () => {
	await runWithUserContext("reader-fixture", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		fixtureSession(chatStore(), "saved-chat")
		const saved = materializeToolResult({
			sessionId: "saved-chat",
			toolCallId: "exact",
			result: "α🐾".repeat(3000),
			maxContextBytes: 4,
		})
		expect(saved.file).not.toBeNull()
		const args = { result_id: saved.file!.id, offset: 1, max_chars: 16 }
		const context = { sessionId: " saved-chat ", maxResultBytes: 1030 }
		const expected = await readStoredToolResult(
			args.result_id,
			context.sessionId.trim(),
			undefined,
			undefined,
			args.offset,
			args.max_chars,
			6,
		)
		const initial = request("read_tool_result", args, context)
		const reply = await invoke(initial)
		expect(reply.result).toEqual(expected)
		expect(reply.result!.text).toBe("🐾α")
		expect(reply.result!.data).toMatchObject({ offset: 1, endOffset: 3, nextOffset: 3 })
		await acknowledge(initial)
	})
})

it("replays an already returned page after real Core loss without reading its unavailable source again", async () => {
	await runWithUserContext("reader-fixture", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		fixtureSession(chatStore(), "lost-source")
		const saved = materializeToolResult({
			sessionId: "lost-source",
			toolCallId: "accepted",
			result: "Returned once α🐾",
			maxContextBytes: 4,
		})
		const initial = request("read_tool_result", { result_id: saved.file!.id }, { sessionId: "lost-source" })
		const accepted = await invoke(initial)
		const path = chatStore().path("lost-source")
		renameSync(path, path + ".held")
		try {
			await restartTestCoreOwner()
			const replayed = await invoke({ ...initial, args: { result_id: "changed-after-reply-loss" } })
			expect(replayed.result).toEqual(accepted.result)
		} finally {
			renameSync(path + ".held", path)
			await acknowledge(initial)
		}
	})
})

it("keeps a damaged-source read repairable across Core loss without changing the requested result", async () => {
	await runWithUserContext("reader-fixture", async () => {
		await enableTestCoreEffects(CLARA_DIR)
		fixtureSession(chatStore(), "repair-source")
		const saved = materializeToolResult({
			sessionId: "repair-source",
			toolCallId: "original",
			result: "Original repairable output",
			maxContextBytes: 4,
		})
		const path = chatStore().path("repair-source")
		const original = readFileSync(path)
		const initial = request("read_tool_result", { result_id: saved.file!.id }, { sessionId: "repair-source" })
		writeFileSync(path, "Interrupted partial write")
		try {
			const waiting = await domainTransport.async<Reply>(initial)
			expect(waiting.retryable).toBe(true)
			expect(waiting.result).toBeUndefined()
			expect(waiting.next?.stage).toBe("result-reader")
			await restartTestCoreOwner()
			writeFileSync(path, original)
			const repaired = await invoke({ ...initial, args: { result_id: "changed" } })
			expect(repaired.result!.text).toBe("Original repairable output")
			await acknowledge(initial)
		} finally {
			writeFileSync(path, original)
		}
	})
})
