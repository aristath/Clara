import { materializeToolResult } from "./tool-result-test-support"
import { expect, it, vi } from "vitest"
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { createHash } from "node:crypto"
import { runWithUserContext, userDataDir } from "../core/users"
import { ToolJobStore } from "../tools/jobs/store"
import { closeJobFiles } from "../tools/jobs/files"
import { fixtureIteration } from "../tools/workflows/test-support"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureMessage, fixtureQueueRecord } from "./file-test-support"
import { updateDocument } from "./document"
import { removeCheckpointRecord, toolResultRecords, readJobConsumption } from "./file-test-support"
import { clearQueueRecords } from "./queue-store"
import * as nativeCheckpoints from "./tool-checkpoints"
import {
	createToolCheckpoint,
	pruneToolCheckpoints,
	checkpointPage,
	checkpointMessage,
	combineToolCheckpoints,
} from "./tool-result-test-support"
import * as results from "./tool-result-test-support"
import { chatToolResultId, parseChatToolResultId, resultRetrievalInstruction } from "./tool-result-test-support"

const checkpoints = {
	...nativeCheckpoints,
	createToolCheckpoint,
	pruneToolCheckpoints,
	checkpointPage,
	checkpointMessage,
	combineToolCheckpoints,
}
const now = 1700000000123
const fixturePath = "packages/conversations/testdata/tool-results-predecessor.json"
type Status = "queued" | "running" | "pending" | "succeeded" | "failed" | "unknown" | "cancelled"

function compareOriginal(value: unknown, path: string, hash: string) {
	const original: unknown = JSON.parse(readFileSync(path, "utf8"))
	expect(
		createHash("sha256")
			.update(JSON.stringify(original, null, 2) + "\n")
			.digest("hex"),
	).toBe(hash)
	// The capture is JSON: absent optional result/error fields are omitted.
	const actual = JSON.parse(JSON.stringify(value)) as { predecessor: string; cases: { name: string }[] }
	const expected = original as typeof actual
	expect(actual.predecessor).toBe(expected.predecessor)
	expect(actual.cases).toHaveLength(expected.cases.length)
	for (let index = 0; index < expected.cases.length; index++)
		expect(actual.cases[index], expected.cases[index].name).toStrictEqual(expected.cases[index])
}

function files(root: string) {
	const snapshot: Record<string, { mode: number; text: string }> = {}
	function visit(directory: string) {
		if (!existsSync(directory)) return
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) visit(path)
			else if (entry.isFile())
				snapshot[relative(root, path)] = { mode: statSync(path).mode & 0o777, text: readFileSync(path, "utf8") }
		}
	}
	visit(root)
	return snapshot
}

it("preserves results, errors and canonical publications captured from the actual TS result/checkpoint implementation", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(now)
	const cases: unknown[] = []
	async function scenario(
		name: string,
		statuses: Status[],
		body: (
			jobs: ToolJobStore,
			ids: string[],
			step: (label: string, work: () => unknown) => Promise<void>,
		) => Promise<void>,
	) {
		await runWithUserContext(`result-fixture-${name}`, async () => {
			const store = chatStore(),
				root = userDataDir(),
				actionRoot = join(root, "actions")
			fixtureSession(store, "chat", "Tool result fixture", now)
			fixtureSession(store, "other", "Other conversation", now)
			fixtureMessage(store, "chat", "user", "Original task α😀", now)
			fixtureMessage(store, "chat", "assistant", "Accepted actions", now)
			let jobs = new ToolJobStore(actionRoot)
			const renames = new Map<string, string>()
			for (const [index, status] of statuses.entries()) {
				const job = jobs.create({
					name: `action-${index}`,
					callId: `call-${index}`,
					args: { nested: { b: 2, a: 1 }, index },
					owner: {
						userId: store.userId,
						sessionId: "chat",
						messageId: 2,
						runId: "original",
						workspace: "/fixture/workspace",
					},
					resources: [],
					dependencies: [],
				})
				renames.set(job.id, `11111111-1111-4111-8111-${String(index + 1).padStart(12, "0")}`)
				if (status === "running" || status === "pending") jobs.claim(job.id)
				if (status === "pending") {
					// Preserve the captured historic provider kind outside today's TS union.
					const external = [{ kind: "fixture", id: "accepted" }] as unknown as Parameters<
						ToolJobStore["pending"]
					>[1]
					jobs.pending(job.id, external, { ok: true, text: "Still pending" })
				}
				if (["succeeded", "failed", "unknown", "cancelled"].includes(status))
					jobs.finish(job.id, status as "succeeded" | "failed" | "unknown" | "cancelled", {
						ok: status === "succeeded",
						text: `Exact ${status} outcome α😀`,
						data: { receipt: index },
					})
			}
			// Seed stable historical identities before exercising the TS policy. Native
			// job allocation remains unmodified; every linked occurrence changes together.
			if (renames.size) {
				updateDocument(store.directory, "chat", (chat) => {
					let text = JSON.stringify(chat)
					for (const [from, to] of renames) text = text.split(from).join(to)
					Object.assign(chat, JSON.parse(text))
				})
				closeJobFiles(actionRoot)
				jobs = new ToolJobStore(actionRoot)
			}
			const ids = [...renames.values()],
				steps: unknown[] = []
			try {
				await body(jobs, ids, async (label, work) => {
					let value: unknown, error: unknown
					try {
						value = await work()
					} catch (cause) {
						const e = cause as Error & { status?: number }
						error = { name: e.name, message: e.message, status: e.status }
					}
					steps.push({ label, value, error, files: files(root) })
				})
				cases.push({ name, steps })
			} finally {
				closeJobFiles(actionRoot)
			}
		})
	}
	try {
		await scenario("paging", [], async (_jobs, _ids, step) => {
			for (const [text, offset, maximum, budget] of [
				["hello", 1, 2, 100],
				["😀α漢x", 0, 16, 6],
				["😀α漢x", 1, 2, 100],
				["a\ud800b", 0, 16, 4],
				["abc", 20, 4, 100],
				["😀", 0, 16, 1],
				["", 0, 16, 0],
			] as const)
				await step(JSON.stringify([text, offset, maximum, budget]), () =>
					(() => {
						const page = results.pageToolResult(text, offset, maximum, budget)
						return { ok: true, text: page.text, data: { resultId: "result-id", ...page.data } }
					})(),
				)
			for (const id of [
				"job:x:result",
				"message:2:result:sc_%CE%B1%3A1",
				"message:0:result:x",
				"message:2:result:%XX",
			])
				await step(id, () => ({
					parsed: parseChatToolResultId(id),
					instruction: resultRetrievalInstruction(id),
				}))
			await step("message-ref", () => chatToolResultId(2, "sc_α:1"))
		})
		await scenario("materialize", [], async (_jobs, _ids, step) => {
			const root = chatStore().directory,
				input = {
					sessionId: "chat",
					messageId: 2,
					toolCallId: "saved-call",
					result: "Exact output α😀\n".repeat(8),
				}
			const options = { managedRoot: root, now: () => now, maxInlineTokens: 1 }
			await step("inline", () => materializeToolResult({ ...input, result: "small" }, { managedRoot: root }))
			let id = ""
			await step("save", () => {
				const result = materializeToolResult(input, options)
				id = result.file!.id
				return result
			})
			await step("reuse", () => materializeToolResult(input, options))
			await step("read", () => results.readStoredToolResult(id, "chat", undefined, root, 1, 9, 20))
			await step("foreign", () => results.readStoredToolResult(id, "other", undefined, root))
			await step("collision", () =>
				materializeToolResult({ ...input, result: "Different output" }, { ...options, id: () => id }),
			)
			await step("canonical-reference", () =>
				materializeToolResult({ ...input, resultId: "job:existing:result", resultUpdatedAt: 123 }, options),
			)
			await step("failed-integrity", () =>
				materializeToolResult(
					{ ...input, toolCallId: "invalid-integrity" },
					{ ...options, verifyStoredResult: () => false },
				),
			)
		})
		for (const status of ["queued", "running", "pending", "succeeded", "failed", "unknown", "cancelled"] as const)
			await scenario(`reuse-${status}`, [status], async (jobs, ids, step) => {
				await step("match", () =>
					checkpoints.reuseAcceptedToolJob(jobs, ids, "chat", chatStore().userId, "action-0", {
						index: 0,
						nested: { a: 1, b: 2 },
					}),
				)
				await step("different-args", () =>
					checkpoints.reuseAcceptedToolJob(jobs, ids, "chat", chatStore().userId, "action-0", { index: 1 }),
				)
				await step("different-tool", () =>
					checkpoints.reuseAcceptedToolJob(jobs, ids, "chat", chatStore().userId, "different", {
						index: 0,
						nested: { a: 1, b: 2 },
					}),
				)
				await step("foreign-user", () =>
					checkpoints.reuseAcceptedToolJob(jobs, ids, "chat", "foreign", "action-0", {
						index: 0,
						nested: { a: 1, b: 2 },
					}),
				)
			})
		await scenario(
			"checkpoint-pages",
			["succeeded", "failed", "unknown", "running", "pending", "queued", "cancelled"],
			async (jobs, ids, step) => {
				let id = "",
					page = ""
				await step(
					"create",
					() =>
						(id = checkpoints.createToolCheckpoint(
							jobs,
							[...ids.toReversed(), ids[0]],
							"chat",
							chatStore().userId,
						)),
				)
				await step("repeat", () => checkpoints.createToolCheckpoint(jobs, ids, "chat", chatStore().userId))
				await step("page", () => checkpoints.checkpointPage(jobs, id, "chat", 0, 2000))
				await step("next-page", () => checkpoints.checkpointPage(jobs, id, "chat", 2, 2000))
				await step("tiny-budget", () => checkpoints.checkpointPage(jobs, id, "chat", 0, 128))
				await step("message", () => (page = checkpoints.checkpointMessage(jobs, id, "chat", 2000)))
				await step("acknowledge", () => checkpoints.acknowledgeToolCheckpoints(jobs, "chat", [page]))
				await step("after-ack", () => checkpoints.checkpointPage(jobs, id, "chat", 0, 4000))
				await step("consumption", () => ids.map((job) => readJobConsumption(job, chatStore().directory)))
				await step("foreign-session", () => checkpoints.checkpointPage(jobs, id, "other"))
				await step("foreign-create", () => checkpoints.createToolCheckpoint(jobs, ids, "chat", "foreign"))
			},
		)
		for (const source of ["transcript", "queue", "observation"])
			await scenario(`recovery-${source}`, ["succeeded", "failed", "unknown"], async (jobs, ids, step) => {
				const id = checkpoints.createToolCheckpoint(jobs, ids, "chat", chatStore().userId),
					page = checkpoints.checkpointMessage(jobs, id, "chat", source === "queue" ? 700 : 4000)
				if (source === "transcript")
					fixtureMessage(
						chatStore(),
						"chat",
						"assistant",
						{ version: 1, parts: [{ type: "tool_result", id, name: "runtime_checkpoint", result: page }] },
						now,
					)
				if (source === "queue")
					fixtureQueueRecord({
						request_id: "recovery",
						session_id: "chat",
						content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "Continue" }] }),
						options: JSON.stringify({ resumeJobIds: [...ids.toReversed(), ids[0]] }),
						status: "failed",
						message_id: null,
						run_id: null,
						error: "Interrupted",
						created_at: now,
					})
				removeCheckpointRecord(id, "chat", chatStore().directory)
				await step("recover", () =>
					source === "observation"
						? checkpoints.acknowledgeToolCheckpoints(jobs, "chat", [page])
						: checkpoints.checkpointPage(jobs, id, "chat", 0, 2000),
				)
				await step("prune", () => checkpoints.pruneToolCheckpoints(jobs))
				await step("read-again", () => checkpoints.checkpointPage(jobs, id, "chat", 0, 4000))
			})
		await scenario("result-references", ["succeeded"], async (jobs, ids, step) => {
			const id = ids[0],
				root = chatStore().directory
			fixtureIteration(jobs, id, 0, "succeeded", { ok: true, text: "Exact loop α😀", data: { retained: true } })
			const message = fixtureMessage(
				chatStore(),
				"chat",
				"assistant",
				{
					version: 1,
					parts: [{ type: "tool_result", id: "tool:α", name: "fixture", result: "Exact message output α😀" }],
				},
				now,
			)
			for (const reference of [
				`job:${id}:result`,
				`job:${id}:arguments`,
				`job:${id}:record`,
				`loop:${id}:0:result`,
				chatToolResultId(message, "tool:α")!,
				"job:missing:result",
				`loop:${id}:99:result`,
				"message:999:result:missing",
				"unknown-result",
			])
				await step(reference, () => results.readStoredToolResult(reference, "chat", jobs, root, 0, 16000, 1000))
			await step("foreign-job", () => results.readStoredToolResult(`job:${id}:result`, "other", jobs, root))
		})
		await scenario("versions-and-combine", ["pending", "succeeded"], async (jobs, ids, step) => {
			const first = checkpoints.createToolCheckpoint(jobs, [ids[0]], "chat", chatStore().userId),
				second = checkpoints.createToolCheckpoint(jobs, [ids[1]], "chat", chatStore().userId),
				page = checkpoints.checkpointMessage(jobs, first, "chat", 4000)
			vi.setSystemTime(now + 1000)
			jobs.finish(ids[0], "succeeded", { ok: true, text: "Completed after observation" })
			await step("ack-old-version", () => checkpoints.acknowledgeToolCheckpoints(jobs, "chat", [page]))
			await step("new-version-unseen", () => checkpoints.checkpointPage(jobs, first, "chat"))
			await step("ack-new-version", () =>
				checkpoints.acknowledgeToolCheckpoints(jobs, "chat", [
					checkpoints.checkpointMessage(jobs, first, "chat", 4000),
				]),
			)
			await step("combine", () =>
				checkpoints.combineToolCheckpoints(jobs, [first, second, first], "chat", chatStore().userId),
			)
			await step("combine-foreign", () =>
				checkpoints.combineToolCheckpoints(jobs, [first, second], "other", chatStore().userId),
			)
			vi.setSystemTime(now)
		})
		const captured = { predecessor: "f3db4f7ebef7e43d0af9423b4f595ca1fbc7d2cd", cases }
		compareOriginal(captured, fixturePath, "2d7d3b7014cf45415b18f88674522bd27f774d4ef208447d036e64c0f157e1a7")
		const firstBoundary = cases.length
		for (const pin of ["active", "queued", "pending", "expired"])
			await scenario(`retention-${pin}`, pin === "pending" ? ["pending"] : [], async (jobs, _ids, step) => {
				const root = chatStore().directory,
					expiry = now + 31 * 24 * 60 * 60 * 1000
				materializeToolResult(
					{ sessionId: "chat", messageId: 2, toolCallId: "retained", result: "Saved result" },
					{ managedRoot: root, now: () => now, maxInlineTokens: 0 },
				)
				if (pin !== "active")
					updateDocument(root, "chat", (chat) => {
						chat.metadata.archived_at = now
					})
				if (pin === "queued")
					fixtureQueueRecord({
						request_id: "retention",
						session_id: "chat",
						content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "Still needed" }] }),
						options: "{}",
						status: "queued",
						message_id: null,
						run_id: null,
						error: null,
						created_at: now,
					})
				await step("fresh", () => results.cleanupExpiredToolResults(root, jobs, now))
				await step("expired", () => results.cleanupExpiredToolResults(root, jobs, expiry))
				await step("saved-records", () => toolResultRecords(root))
				if (pin === "queued") {
					clearQueueRecords("chat")
					await step("after-queue-release", () => results.cleanupExpiredToolResults(root, jobs, expiry))
				}
			})
		await scenario("checkpoint-empty-and-prune", [], async (jobs, _ids, step) => {
			let id = ""
			await step(
				"create-empty",
				() => (id = checkpoints.createToolCheckpoint(jobs, ["missing-job"], "chat", chatStore().userId)),
			)
			await step("empty-page", () => checkpoints.checkpointPage(jobs, id, "chat"))
			await step("prune-empty", () => checkpoints.pruneToolCheckpoints(jobs))
			await step("missing-after-prune", () => checkpoints.checkpointPage(jobs, id, "chat"))
		})
		await scenario("persistence-failure", [], async (_jobs, _ids, step) => {
			writeFileSync(chatStore().path("chat"), "damaged canonical conversation")
			await step("bounded-fallback", () =>
				materializeToolResult(
					{
						sessionId: "chat",
						messageId: 2,
						toolCallId: "failed",
						result: "α😀".repeat(6000),
						maxContextBytes: 2000,
					},
					{ managedRoot: chatStore().directory, maxInlineTokens: 0, now: () => now },
				),
			)
			await step("healthy-session-inline", () =>
				materializeToolResult(
					{ sessionId: "other", toolCallId: "healthy", result: "Still readable" },
					{ managedRoot: chatStore().directory },
				),
			)
		})
		const boundaries = { predecessor: captured.predecessor, cases: cases.slice(firstBoundary) },
			boundaryPath = "packages/conversations/testdata/tool-results-boundaries-predecessor.json"
		compareOriginal(boundaries, boundaryPath, "04a9bc4e3c100bf7aac27da73c1660ac323c6a0179f08f77303e96fa7d35da56")
	} finally {
		closeJobFiles()
		vi.useRealTimers()
	}
})
