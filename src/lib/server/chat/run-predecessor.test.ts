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

const failure = vi.hoisted(() => ({ remaining: 0 }))
vi.mock("./conversation-engine", async (original) => {
	const module = await original<typeof import("./conversation-engine")>()
	return {
		...module,
		conversationQuery: <T>(request: Record<string, unknown>): T => {
			if (
				failure.remaining &&
				(request.op === "write" ||
					(request.op === "autonomy" &&
						request.action === "chatRun" &&
						!["project", "reply-token"].includes(String(request.command))))
			) {
				failure.remaining--
				throw Object.assign(new Error("Fixture publication failed"), { storage: true })
			}
			return module.conversationQuery<T>(request)
		},
	}
})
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
function publishParts(...args: Parameters<typeof runs.emitRunParts>): void {
	expect(runs.emitRunParts(...args)).toBe(true)
}

it("matches actual TS run lifecycle decisions, event ordering and saved records", () => {
	vi.useFakeTimers()
	const cases: unknown[] = []
	function scenario(
		name: string,
		body: (run: runs.ChatRun, record: (label: string, operation: () => unknown) => void) => void,
		ephemeral = false,
		queued = false,
	) {
		runWithUserContext(`run-fixture-${name}`, () => {
			vi.setSystemTime(1700000000000)
			const store = chatStore()
			fixtureSession(store, "chat", "Fixture", 1700000000000)
			const events: unknown[] = [],
				completion: unknown[] = []
			const stop = runs.onChatRunComplete((run, status, error) =>
				completion.push(structuredClone({ id: run.id, status, error, content: run.assistantContent })),
			)
			const accepted = queued
				? queueChatMessage({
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
				? runs.createEphemeralChatRun()
				: runs.createPersistentChatRun("chat", claim?.runId ?? "run")
			const unsubscribe = runs.subscribeChatRun(run, (event, index) => {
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
			const record = (label: string, operation: () => unknown) => {
				let result: unknown
				try {
					result = { value: operation() ?? null }
				} catch (error) {
					result = { error: (error as Error).message }
				}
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
				record("created", () => undefined)
				body(run, record)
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
				failure.remaining = 0
				unsubscribe()
				stop()
				if (run.status === "running") void runs.finishRun(run, "cancelled")
			}
		})
	}
	try {
		scenario("batched-text", (run, record) => {
			record("pending", () => {
				runs.emitRunText(run, "one")
				runs.emitRunText(run, "two")
			})
			record("timer", () => {
				vi.advanceTimersByTime(60)
			})
			record("finish", () => {
				runs.emitRunText(run, "three")
				void runs.finishRun(run, "done")
			})
			record("replay", () => {
				const replay: unknown[] = []
				runs.subscribeChatRun(run, (event, index) => replay.push({ event, index }), 0)
				return replay
			})
		})
		scenario("threshold", (run, record) => {
			record("flush", () => runs.emitRunText(run, "😀".repeat(256)))
			record("finish", () => {
				void runs.finishRun(run, "done")
			})
		})
		scenario("mixed-output", (run, record) => {
			record("parts", () =>
				publishParts(run, [
					{ type: "text", text: "First" },
					{ type: "tool_call", id: "call", name: "fixture", args: { value: 3 } },
					{ type: "tool_result", id: "call", name: "fixture", result: "Saved" },
					{ type: "image", assetId: "image", filename: "image.png", mimeType: "image/png" },
					{ type: "audio", assetId: "audio", filename: "audio.wav", mimeType: "audio/wav" },
					{ type: "video", assetId: "video", filename: "video.mp4", mimeType: "video/mp4" },
				]),
			)
			record("finish", () => {
				void runs.finishRun(run, "cancelled")
			})
		})
		for (const status of ["done", "error", "cancelled"] as const)
			for (const text of ["", "   ", "Partial response"])
				scenario(`${status}-${text.length}`, (run, record) => {
					record("text", () => runs.emitRunText(run, text))
					record("finish", () => {
						void runs.finishRun(run, status, status === "error" ? "Provider unavailable" : undefined)
					})
				})
		for (const text of ["", "Before steer"])
			scenario(`split-${text.length}`, (run, record) => {
				record("split", () => {
					runs.emitRunText(run, text)
					vi.setSystemTime(1700000001000)
					const incoming = chatStore().appendMessage("chat", "user", {
						version: 1,
						parts: [{ type: "text", text: "New direction" }],
					})!
					runs.enqueueSteer(run, {
						messageId: incoming.id,
						createdAt: incoming.created_at,
						content: incoming.content,
					})
					runs.drainSteeringQueue(run)
					return runs.splitAssistantMessage(run)
				})
				record("finish", () => {
					runs.emitRunText(run, "After steer")
					void runs.finishRun(run, "done")
				})
			})
		scenario("retry-actions", (run, record) => {
			runs.emitRunText(run, "Earlier work.")
			const checkpoint = runs.beginRunAttempt(run)
			record("attempt", () => {
				runs.emitRunText(run, "Failed prose")
				publishParts(run, [
					{ type: "tool_call", id: "accepted", name: "fixture", args: {} },
					{ type: "tool_result", id: "accepted", name: "fixture", result: "Saved" },
					{ type: "image", assetId: "saved", filename: "image.png", mimeType: "image/png" },
				])
			})
			record("retry", () => runs.retryRunAttempt(run, checkpoint, 1))
			record("retry-again", () => {
				runs.emitRunText(run, "Another failed prose")
				runs.retryRunAttempt(run, checkpoint, 2)
			})
			record("finish", () => {
				runs.emitRunText(run, "Recovered")
				void runs.finishRun(run, "done")
			})
		})
		scenario("failed-flush", (run, record) => {
			failure.remaining = 1
			record("failed", () =>
				publishParts(run, [{ type: "tool_result", id: "accepted", name: "fixture", result: "Saved" }]),
			)
			record("finish", () => {
				runs.emitRunText(run, "Retained")
				void runs.finishRun(run, "done")
			})
		})
		scenario("failed-finalization", (run, record) => {
			runs.emitRunText(run, "Pending reply")
			failure.remaining = 1
			record("finish", () => {
				void runs.finishRun(run, "done")
			})
		})
		scenario("accepted-job", (run, record) => {
			record("accepted", () => {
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
				publishParts(run, [
					{ type: "tool_call", id: "call", name: "write_file", args: {} },
					{ type: "tool_result", id: "call", name: "write_file", result: "Saved result" },
				])
			})
			record("finish", () => {
				void runs.finishRun(run, "done")
			})
		})
		scenario(
			"ephemeral",
			(run, record) => {
				record("text", () => runs.emitRunText(run, "Ephemeral"))
				record("finish", () => {
					void runs.finishRun(run, "done")
				})
			},
			true,
		)
		scenario(
			"queue-linked",
			(run, record) => {
				record("queue", () =>
					queueChatMessage({
						sessionId: "chat",
						requestId: "later",
						content: { version: 1, parts: [{ type: "text", text: "Later" }] },
					}),
				)
				record("finish", () => {
					runs.emitRunText(run, "Completed")
					void runs.finishRun(run, "done")
					queueQuery("finish", { id: queuedRecords()[0].id, runId: run.id, status: "done" })
					return queuedRecords()
				})
			},
			false,
			true,
		)
		scenario("recovery", (run, record) => {
			record("partial", () => publishParts(run, [{ type: "text", text: "Partial" }]))
			record("canonical-restart", () => {
				const files = new FileChatStore(chatStore().directory, currentUserId(), false)
				recoverFileChats(files, 1700000001000)
				return files.read("chat")
			})
		})
	} finally {
		vi.useRealTimers()
		failure.remaining = 0
	}
	const path = join(process.cwd(), "packages/conversations/testdata/chat-run-predecessor.json")
	compareRunPredecessor(cases, JSON.parse(readFileSync(path, "utf8")) as unknown[])
})
