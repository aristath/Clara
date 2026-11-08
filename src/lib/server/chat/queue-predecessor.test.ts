import { expect, it, vi } from "vitest"
import { setTimeout as sleep } from "node:timers/promises"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { textContent } from "@clara/shared"
import type { ChatRun } from "./run-state"
import type { ChatRequestBody } from "./runner"

const harness = vi.hoisted(() => ({
	calls: [] as unknown[],
	runs: [] as { run: ChatRun; resolve: () => void }[],
	locked: new Set<string>(),
}))
import { currentUserId, runWithUserContext } from "../core/users"
import { loadDeviceSettings, saveDeviceSettings } from "../core/settings-unit.test-support"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureRunRecord } from "./file-test-support"
import { createPersistentChatRun, emitRunParts, finishRun, getChatRun } from "./run-state"
import {
	queueChatMessage,
	listQueuedChatMessages,
	getChatQueueState,
	retryQueuedChatMessage,
	trySteerChatMessage,
	stopChatMessageQueue,
} from "./message-queue"
import { queueQuery, queuedRecords, updateQueueRecord, queueReceipt } from "./queue-store"
import { getToolJobStore } from "../tools/jobs/runtime-store"

// Drive the native planner with controlled live facts and completion events.
// All admission, queue recovery and mutation decisions remain in queuePlan/finish.
// Actual native dispatch/model lifetimes are exercised by message-queue.test.ts.
async function processChatMessageQueue() {
	const candidates = queueQuery<{ ids: string[]; errors: unknown[] }>("candidates")
	expect(candidates.errors).toEqual([])
	for (const sessionId of candidates.ids) {
		const plan = getToolJobStore().files.request<{
			run?: { body: ChatRequestBody & { sessionId: string }; runId: string; queueId: number }
		}>("queuePlan", {
			sessionId,
			running: getChatRun(null, sessionId)?.status === "running",
			locked: harness.locked.has(sessionId),
			privateEnabled: loadDeviceSettings().subconsciousEnabled !== false,
		})
		if (!plan.run) continue
		const { body, runId, queueId } = plan.run
		harness.calls.push(structuredClone({ body, runId }))
		const run = await createPersistentChatRun(sessionId, runId)
		const completion = new Promise<void>((resolve) => harness.runs.push({ run, resolve }))
		void completion.then(() => queueQuery("finish", { id: queueId, runId, status: run.status, error: run.error }))
	}
}

function disk(root: string) {
	const files: Record<string, { text: string; mode: number }> = {}
	function walk(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) walk(path)
			else if (entry.isFile())
				files[relative(root, path)] = { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 }
		}
	}
	walk(root)
	return files
}
async function settle() {
	await new Promise<void>((resolve) => setImmediate(resolve))
	const deadline = vi.getRealSystemTime() + 3000
	while (harness.calls.length !== harness.runs.length) {
		if (vi.getRealSystemTime() >= deadline) throw new Error("Queued native run registration did not settle")
		await sleep(1)
	}
}
async function finish(index: number, status: "done" | "error" | "cancelled" = "done") {
	const entry = harness.runs[index]
	await runWithUserContext(entry.run.userId, async () => {
		await emitRunParts(entry.run, [{ type: "text", text: "A saved reply 🌿" }])
		void (await finishRun(entry.run, status, status === "error" ? "Model unavailable" : undefined))
	})
	entry.resolve()
}

it("matches captured TypeScript queue decisions, requests, and canonical bytes through native planning", async () => {
	vi.useFakeTimers({ toFake: ["Date"] })
	const cases: unknown[] = []
	const send = (requestId: string, sessionId = "a", text = requestId) =>
		queueChatMessage({ requestId, sessionId, content: textContent(text) })
	async function scenario(name: string, run: (record: (fn: () => unknown) => Promise<void>) => Promise<void>) {
		await runWithUserContext(`queue-fixture-${name}`, async () => {
			vi.setSystemTime(10000)
			harness.calls = []
			harness.runs = []
			harness.locked.clear()
			const results: unknown[] = []
			for (const id of ["a", "b"]) fixtureSession(chatStore(), id)
			await run(async (fn) => {
				try {
					results.push({ value: structuredClone((await fn()) ?? null) })
				} catch (error) {
					results.push({ error: (error as Error).message })
				}
			})
			for (let index = 0; index < harness.runs.length; index++) {
				if (harness.runs[index].run.status === "running") await finish(index)
				await settle()
				await processChatMessageQueue()
			}
			const root = chatStore().directory
			const ids = new Map<string, string>()
			const normalized = JSON.stringify({ name, results, calls: harness.calls, files: disk(root) })
				.split(root)
				.join("/fixture/chats")
				.replace(/"historyRevision":"[^"]+"/g, '"historyRevision":"<fingerprint>"')
				.replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, (id) => {
					if (!ids.has(id)) ids.set(id, `uuid${ids.size + 1}`)
					return ids.get(id)!
				})
			cases.push(JSON.parse(normalized))
		})
	}
	try {
		await scenario("accept", async (record) => {
			await record(() => send("first", "a", "Ελληνικά 🌿"))
			await record(() => send("first", "a", "Ελληνικά 🌿"))
			await record(() => send("first", "a", "Different"))
			await record(() => send("first", "b", "Ελληνικά 🌿"))
			await record(() =>
				queueChatMessage({
					requestId: "new-chat",
					content: textContent("First message"),
					temperature: 0.4,
					agentId: "agent",
					skillId: "skill",
				}),
			)
			await record(queuedRecords)
		})
		await scenario("fifo", async (record) => {
			await send("first")
			await send("second")
			await send("other", "b")
			await record(processChatMessageQueue)
			await record(() => listQueuedChatMessages("a"))
			await finish(0)
			await settle()
			await record(processChatMessageQueue)
			await record(() => getChatQueueState("a"))
		})
		await scenario("failed", async (record) => {
			await send("first")
			await send("second")
			await processChatMessageQueue()
			await finish(0, "error")
			await settle()
			await record(processChatMessageQueue)
			await record(() => listQueuedChatMessages("a"))
			const row = queueReceipt("first")!
			await record(() => retryQueuedChatMessage(row.id, "b"))
			await record(() => retryQueuedChatMessage(row.id, "a"))
			await record(processChatMessageQueue)
		})
		await scenario("cancelled", async (record) => {
			await send("first")
			await send("second")
			await processChatMessageQueue()
			await finish(0, "cancelled")
			await settle()
			await record(processChatMessageQueue)
			await record(queuedRecords)
		})
		await scenario("eligibility", async (record) => {
			await send("held")
			harness.locked.add("a")
			await record(processChatMessageQueue)
			harness.locked.clear()
			chatStore().update("a", (chat) => {
				chat.metadata.archived_at = 9000
			})
			await record(processChatMessageQueue)
			chatStore().update("a", (chat) => {
				chat.metadata.archived_at = null
			})
			await record(processChatMessageQueue)
		})
		await scenario("steering", async (record) => {
			await send("first")
			await processChatMessageQueue()
			const input = { requestId: "steer", sessionId: "a", content: textContent("A new direction") }
			await record(async () => await trySteerChatMessage(input))
			await record(() => getChatQueueState("a"))
			await finish(0)
			await settle()
			await record(async () => await trySteerChatMessage(input))
			await record(async () => await trySteerChatMessage({ ...input, content: textContent("Different") }))
		})
		for (const status of ["done", "error", "interrupted"] as const)
			await scenario(`recovery-${status}`, async (record) => {
				const row = await send("saved")
				const message = chatStore().appendMessage("a", "user", textContent("saved"), { requestId: "saved" })!
				fixtureRunRecord(chatStore(), "old-run", "Old run", "a", status, 8000, 9000)
				updateQueueRecord(row.id, { status: "running", run_id: "old-run", message_id: message.id })
				await record(processChatMessageQueue)
				await record(queuedRecords)
			})
		await scenario("accepted-job", async (record) => {
			const row = await send("saved")
			await processChatMessageQueue()
			const jobs = getToolJobStore()
			const job = jobs.create({
				name: "write_file",
				args: { path: "proof.md" },
				callId: "accepted",
				owner: {
					userId: currentUserId(),
					sessionId: "a",
					runId: harness.runs[0].run.id,
					workspace: "/fixture",
				},
				resources: [],
				dependencies: [],
			})
			await finish(0, "error")
			await settle()
			await record(() => retryQueuedChatMessage(row.id, "a"))
			await record(processChatMessageQueue)
			jobs.finish(job.id, "succeeded", { ok: true, text: "Already written" })
			await record(processChatMessageQueue)
			await record(queuedRecords)
		})
		await scenario("history", async (record) => {
			const row = await send("old")
			chatStore().update("a", (chat) => {
				chat.metadata.meta.history_queue_cutoff = row.id
			})
			await record(() => listQueuedChatMessages("a"))
			await record(processChatMessageQueue)
			// The native writer has already replaced the retired post-write cleanup.
			await record(() => undefined)
			await record(() => send("old"))
			await send("new")
			await record(processChatMessageQueue)
		})
		await scenario("private-disabled", async (record) => {
			const settings = loadDeviceSettings()
			try {
				saveDeviceSettings({ ...settings, subconsciousEnabled: false })
				chatStore().update("b", (chat) => {
					chat.metadata.meta.system = { kind: "inner_thought", ownerUserId: "clara" }
				})
				await send("private", "b")
				await send("public")
				await record(processChatMessageQueue)
				await record(queuedRecords)
			} finally {
				saveDeviceSettings(settings)
			}
		})
		const path = "packages/conversations/testdata/queue-predecessor.json"
		interface Snapshot {
			calls: unknown[]
			name: string
			files: Record<string, { text: string; mode: number }>
		}
		const predecessor = (JSON.parse(readFileSync(path, "utf8")) as { cases: Snapshot[] }).cases
		// Atomic publication removes exactly these writes. All decisions, requests,
		// identifiers, other bytes and modes must still match the captured TS source.
		const removed: Record<string, Record<string, number>> = {
			accept: { "uuid1.md": 1 },
			fifo: { "a.md": 6, "b.md": 3 },
			failed: { "a.md": 8 },
			cancelled: { "a.md": 6 },
			eligibility: { "a.md": 3 },
			steering: { "a.md": 4 },
			"recovery-interrupted": { "a.md": 2 },
			"accepted-job": { "a.md": 5 },
			history: { "a.md": 4 },
			"private-disabled": { "a.md": 3, "b.md": 3 },
		}
		// Each migrated run adds one durable flush but combines registration and
		// completion: exactly one further publication removed per executed run.
		const lifecycle: Record<string, Record<string, number>> = {
			fifo: { "a.md": 2, "b.md": 1 },
			failed: { "a.md": 3 },
			cancelled: { "a.md": 2 },
			eligibility: { "a.md": 1 },
			steering: { "a.md": 1 },
			"recovery-interrupted": { "a.md": 1 },
			"accepted-job": { "a.md": 2 },
			history: { "a.md": 1 },
			"private-disabled": { "a.md": 1, "b.md": 1 },
		}

		const normalized = structuredClone(cases) as Snapshot[]
		for (const [index, actual] of normalized.entries()) {
			const expected = predecessor[index]
			expect(actual.calls, `${actual.name} native plans`).toEqual(expected.calls)
			for (const [file, value] of Object.entries(actual.files)) {
				if (!file.endsWith(".md")) continue
				const before = (JSON.parse(expected.files[file].text.split("\n")[1]) as { revision: number }).revision
				const after = (JSON.parse(value.text.split("\n")[1]) as { revision: number }).revision
				expect(before - after, `${actual.name}/${file} removed publications`).toBe(
					(removed[actual.name]?.[file] ?? 0) + (lifecycle[actual.name]?.[file] ?? 0),
				)
				value.text = value.text.replace(/"revision":\d+/, `"revision":${before}`)
			}
		}
		expect(normalized).toEqual(predecessor)
		expect(cases).toHaveLength(12)
	} finally {
		await stopChatMessageQueue()
		vi.useRealTimers()
	}
})
