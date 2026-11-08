import { setTimeout as sleep } from "node:timers/promises"
import { observeChatRun, recoverUnavailableChat } from "./live-test-support"
import { compareRunPredecessor } from "./run-predecessor-comparison"
import { expect, it, vi } from "vitest"
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs"
import { join, relative } from "node:path"
import { runWithUserContext, currentUserId, userDataDir } from "../core/users"
import { chatStore, FileChatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { documentSnapshot } from "./document"
import { getChatRunRecord } from "../observability/chat-run-history"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { queueChatMessage } from "./message-queue"
import { queueQuery, queuedRecords } from "./queue-store"
import { recoverFileChats } from "./recovery"
import * as runs from "./run-state"

vi.mock("./message-queue", async (original) => ({
	...(await original<typeof import("./message-queue")>()),
	startChatMessageQueue: () => undefined,
}))
function files(root: string) {
	const values: Record<string, unknown> = {}
	function visit(directory: string) {
		if (!existsSync(directory)) return
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(directory, entry.name)
			values[relative(root, path)] = {
				mode: statSync(path).mode & 0o777,
				...(entry.isFile() ? { text: readFileSync(path, "utf8") } : { directory: true }),
			}
			if (entry.isDirectory()) visit(path)
		}
	}
	visit(root)
	return values
}
function view(run: runs.ChatRun) {
	const {
		id,
		userId,
		sessionId,
		assistantMessageId,
		assistantMessageCreatedAt,
		rootAssistantMessageId,
		messageEventStart,
		status,
		error,
		phase,
		createdAt,
		updatedAt,
		assistantContent,
		pendingMessageEvents,
		toolParts,
		streamEvents,
		steeringQueue,
		acceptingSteers,
	} = run
	return structuredClone({
		id,
		userId,
		sessionId,
		assistantMessageId,
		assistantMessageCreatedAt,
		rootAssistantMessageId,
		messageEventStart,
		status,
		error,
		phase,
		createdAt,
		updatedAt,
		assistantContent,
		pendingMessageEvents,
		toolParts,
		streamEvents,
		steeringQueue,
		acceptingSteers,
	})
}
// The caller now uses an explicit publication acknowledgement. Keep the
// predecessor's void return while still comparing every event and saved record.
async function publishParts(...args: Parameters<typeof runs.emitRunParts>): Promise<void> {
	expect(await runs.emitRunParts(...args)).toBe(true)
}

it("matches actual TS run lifecycle decisions, event ordering and saved records", async () => {
	vi.useFakeTimers()
	const cases: unknown[] = []
	async function scenario(
		name: string,
		body: (
			run: runs.ChatRun,
			record: (label: string, operation: () => unknown) => Promise<void>,
			flush: () => Promise<void>,
		) => Promise<void>,
		ephemeral = false,
		queued = false,
	) {
		await runWithUserContext(`run-fixture-${name}`, async () => {
			vi.setSystemTime(1700000000000)
			const store = chatStore()
			fixtureSession(store, "chat", "Fixture", 1700000000000)
			const events: unknown[] = [],
				completion: unknown[] = []
			const stop = runs.onChatRunComplete((run, status, error) =>
				completion.push(structuredClone({ id: run.id, status, error, content: run.assistantContent })),
			)
			const accepted = queued
				? await queueChatMessage({
						sessionId: "chat",
						requestId: "original",
						content: { version: 1, parts: [{ type: "text", text: "One accepted input" }] },
					})
				: undefined
			const claim = accepted
				? getToolJobStore().files.request<{ run: { runId: string } }>("queuePlan", {
						sessionId: "chat",
						privateEnabled: true,
					}).run
				: undefined
			const run = ephemeral
				? await runs.createEphemeralChatRun()
				: await runs.createPersistentChatRun("chat", claim?.runId ?? "run")
			const observer = await observeChatRun(run, (event, index) => {
				events.push(
					structuredClone({
						event,
						index,
						live: store.messages("chat", { includeStreaming: true }),
						canonical: documentSnapshot(store.directory, "chat"),
					}),
				)
			})
			const steps: unknown[] = []
			const record = async (label: string, operation: () => unknown) => {
				let result: unknown
				try {
					result = { value: (await operation()) ?? null }
				} catch (error) {
					result = { error: (error as Error).message }
				}
				await observer.flush()
				steps.push(
					structuredClone({
						label,
						result,
						run: view(run),
						record: getChatRunRecord(run.id, true),
						events,
						completion,
						live: store.read("chat"),
						canonical: documentSnapshot(store.directory, "chat"),
						files: files(userDataDir()),
					}),
				)
			}
			try {
				await record("created", () => undefined)
				await body(run, record, () => observer.flush())
				let normalized = JSON.stringify({ name, steps })
				const ids = new Map<string, string>()
				normalized = normalized.replace(
					/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
					(id) => {
						if (!ids.has(id)) ids.set(id, `uuid${ids.size + 1}`)
						return ids.get(id)!
					},
				)
				normalized = normalized.split(userDataDir()).join("<USER>")
				cases.push(JSON.parse(normalized))
			} finally {
				await observer.stop()
				stop()
				if (run.status === "running") void (await runs.finishRun(run, "cancelled"))
			}
		})
	}
	try {
		await scenario("batched-text", async (run, record) => {
			await record("pending", async () => {
				await runs.emitRunText(run, "one")
				await runs.emitRunText(run, "two")
			})
			await record("timer", async () => {
				vi.advanceTimersByTime(60)
				await sleep(70)
			})
			await record("finish", async () => {
				await runs.emitRunText(run, "three")
				void (await runs.finishRun(run, "done"))
			})
			await record("replay", async () => {
				const replay: unknown[] = []
				const replayObserver = await observeChatRun(run, (event, index) => replay.push({ event, index }), 0)
				await replayObserver.flush()
				await replayObserver.stop()
				return replay
			})
		})
		await scenario("threshold", async (run, record) => {
			await record("flush", async () => await runs.emitRunText(run, "😀".repeat(256)))
			await record("finish", async () => {
				void (await runs.finishRun(run, "done"))
			})
		})
		await scenario("mixed-output", async (run, record) => {
			await record(
				"parts",
				async () =>
					await publishParts(run, [
						{ type: "text", text: "First" },
						{ type: "tool_call", id: "call", name: "fixture", args: { value: 3 } },
						{ type: "tool_result", id: "call", name: "fixture", result: "Saved" },
						{ type: "image", assetId: "image", filename: "image.png", mimeType: "image/png" },
						{ type: "audio", assetId: "audio", filename: "audio.wav", mimeType: "audio/wav" },
						{ type: "video", assetId: "video", filename: "video.mp4", mimeType: "video/mp4" },
					]),
			)
			await record("finish", async () => {
				void (await runs.finishRun(run, "cancelled"))
			})
		})
		for (const status of ["done", "error", "cancelled"] as const)
			for (const text of ["", "   ", "Partial response"])
				await scenario(`${status}-${text.length}`, async (run, record) => {
					await record("text", async () => await runs.emitRunText(run, text))
					await record("finish", async () => {
						void (await runs.finishRun(
							run,
							status,
							status === "error" ? "Provider unavailable" : undefined,
						))
					})
				})
		for (const text of ["", "Before steer"])
			await scenario(`split-${text.length}`, async (run, record) => {
				await record("split", async () => {
					await runs.emitRunText(run, text)
					vi.setSystemTime(1700000001000)
					const incoming = chatStore().appendMessage("chat", "user", {
						version: 1,
						parts: [{ type: "text", text: "New direction" }],
					})!
					await runs.enqueueSteer(run, {
						messageId: incoming.id,
						createdAt: incoming.created_at,
						content: incoming.content,
					})
					await runs.drainSteeringQueue(run)
					return await runs.splitAssistantMessage(run)
				})
				await record("finish", async () => {
					await runs.emitRunText(run, "After steer")
					void (await runs.finishRun(run, "done"))
				})
			})
		await scenario("retry-actions", async (run, record, flush) => {
			await runs.emitRunText(run, "Earlier work.")
			const checkpoint = await runs.beginRunAttempt(run)
			// Capture the published earlier text before the next write advances
			// the canonical row read by this asynchronous event observer.
			await flush()
			await record("attempt", async () => {
				// One accepted publication keeps this comparison independent of
				// whether Go's real timer fires between separate IPC requests.
				await publishParts(run, [
					{ type: "text", text: "Failed prose" },
					{ type: "tool_call", id: "accepted", name: "fixture", args: {} },
					{ type: "tool_result", id: "accepted", name: "fixture", result: "Saved" },
					{ type: "image", assetId: "saved", filename: "image.png", mimeType: "image/png" },
				])
			})
			await record("retry", async () => await runs.retryRunAttempt(run, checkpoint, 1))
			await record("retry-again", async () => {
				// This snapshot asserts identical retries make no canonical write.
				// Pending/flushed prose rollback is exercised directly in Go.
				await runs.retryRunAttempt(run, checkpoint, 2)
			})
			await record("finish", async () => {
				await runs.emitRunText(run, "Recovered")
				// Go's timer runs independently of Vitest's clock. Observe its
				// durable flush so the publication count cannot race finish.
				const deadline = vi.getRealSystemTime() + 3000
				while (runs.getChatRun(run.id, null)!.pendingMessageEvents.length) {
					expect(vi.getRealSystemTime()).toBeLessThan(deadline)
					await sleep(1)
				}
				await flush()
				void (await runs.finishRun(run, "done"))
			})
		})
		await scenario("failed-flush", async (run, record) => {
			await record(
				"failed",
				async () =>
					await publishParts(run, [
						{ type: "tool_result", id: "accepted", name: "fixture", result: "Saved" },
					]),
			)
			await record("finish", async () => {
				await runs.emitRunText(run, "Retained")
				void (await runs.finishRun(run, "done"))
			})
		})
		await scenario("failed-finalization", async (run, record) => {
			await runs.emitRunText(run, "Pending reply")
			await record("finish", async () => {
				await recoverUnavailableChat(
					run,
					() => runs.finishRun(run, "done"),
					() => {
						expect(run.status).toBe("running")
					},
				)
			})
		})
		await scenario("accepted-job", async (run, record) => {
			await record("accepted", async () => {
				const jobs = getToolJobStore()
				const job = jobs.create({
					name: "write_file",
					args: { path: "/fixture/never-executed", content: "Stored" },
					callId: "call",
					owner: {
						userId: currentUserId(),
						sessionId: "chat",
						runId: run.id,
						messageId: run.assistantMessageId,
						workspace: "/fixture",
					},
					resources: [],
					dependencies: [],
				})
				jobs.claim(job.id)
				jobs.finish(job.id, "succeeded", { ok: true, text: "Saved result" })
				await publishParts(run, [
					{ type: "tool_call", id: "call", name: "write_file", args: {} },
					{ type: "tool_result", id: "call", name: "write_file", result: "Saved result" },
				])
			})
			await record("finish", async () => {
				void (await runs.finishRun(run, "done"))
			})
		})
		await scenario(
			"ephemeral",
			async (run, record) => {
				await record("text", async () => await runs.emitRunText(run, "Ephemeral"))
				await record("finish", async () => {
					void (await runs.finishRun(run, "done"))
				})
			},
			true,
		)
		await scenario(
			"queue-linked",
			async (run, record, flush) => {
				await record("queue", () =>
					queueChatMessage({
						sessionId: "chat",
						requestId: "later",
						content: { version: 1, parts: [{ type: "text", text: "Later" }] },
					}),
				)
				await record("finish", async () => {
					await runs.emitRunText(run, "Completed")
					void (await runs.finishRun(run, "done"))
					await flush()
					queueQuery("finish", { id: queuedRecords()[0].id, runId: run.id, status: "done" })
					return queuedRecords()
				})
			},
			false,
			true,
		)
		await scenario("recovery", async (run, record) => {
			await record("partial", async () => await publishParts(run, [{ type: "text", text: "Partial" }]))
			await record("canonical-restart", () => {
				const files = new FileChatStore(chatStore().directory, currentUserId(), false)
				recoverFileChats(files, 1700000001000)
				return files.read("chat")
			})
		})
	} finally {
		vi.useRealTimers()
	}
	const path = join(process.cwd(), "packages/conversations/testdata/chat-run-predecessor.json")
	compareRunPredecessor(cases, JSON.parse(readFileSync(path, "utf8")) as unknown[])
})
