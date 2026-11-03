import { expect, it, vi } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { normalizeContent } from "@clara/shared"
import type { ChatRequestBody } from "./execution"
const harness = vi.hoisted(() => ({ calls: [] as unknown[] }))
vi.mock("./runner", async () => {
	const state = await import("./run-state")
	return {
		...state,
		startPersistentChatRun: (body: ChatRequestBody & { sessionId: string }, runId?: string) => {
			harness.calls.push({ body, runId, at: Date.now() })
			const run = state.createPersistentChatRun(body.sessionId, runId)
			state.emitRunParts(run, [{ type: "text", text: "A later thought 🌿" }])
			state.finishRun(run, "done")
			return { run, completion: Promise.resolve() }
		},
	}
})
import { runWithUserContext, userDataDir } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureFollowUp } from "./file-test-support"
import { createPersistentChatRun, emitRunParts, finishRun } from "./run-state"
import { followUpSeconds, requestFollowUp, runFollowUpTick, followUpAvailable } from "./follow-ups"
import { readFollowUp, followUpSourceHash } from "./follow-up-store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { queueChatMessage } from "./message-queue"

function disk(root: string) {
	const result: Record<string, unknown> = {}
	function walk(dir: string) {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name)
			if (e.isDirectory()) walk(p)
			else if (e.isFile())
				result[relative(root, p)] = { text: readFileSync(p, "utf8"), mode: statSync(p).mode & 0o777 }
		}
	}
	walk(root)
	return result
}
it("matches captured TypeScript follow-up decisions, requests and canonical bytes", () => {
	vi.useFakeTimers()
	vi.setSystemTime(10000)
	const cases: unknown[] = []
	function scenario(name: string, run: (record: (fn: () => unknown) => unknown) => void) {
		runWithUserContext(`follow-fixture-${name}`, () => {
			harness.calls = []
			const results: unknown[] = []
			const record = (fn: () => unknown) => {
				try {
					const value = fn()
					results.push({ value: value ?? null })
					return value
				} catch (e) {
					results.push({ error: (e as Error).message })
					return undefined
				}
			}
			run(record)
			const root = userDataDir(`follow-fixture-${name}`)
			const ids = new Map<string, string>()
			const normalized = JSON.stringify({ name, results, calls: harness.calls, files: disk(root) })
				.split(root)
				.join("/fixture")
				.replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, (id) => {
					if (!ids.has(id)) ids.set(id, `uuid${ids.size + 1}`)
					return ids.get(id)!
				})
			cases.push(JSON.parse(normalized))
		})
	}
	function source() {
		fixtureSession(chatStore(), "chat", "A conversation", 1000)
		chatStore().appendMessage("chat", "user", normalizeContent("Give me a moment."))
		const run = createPersistentChatRun("chat", "source-run")
		emitRunParts(run, [{ type: "text", text: "Take your time. Ελληνικά 🌿" }])
		return run
	}
	const read = () => readFollowUp(chatStore().directory, "chat")
	try {
		scenario("normalization", (record) => {
			source()
			for (const value of [
				undefined,
				null,
				"",
				true,
				{},
				[],
				NaN,
				Infinity,
				-Infinity,
				-1,
				-0,
				0,
				0.25,
				"2.5",
				"  +2.5e2 ",
				"0x10",
				"1_000",
				"Infinity",
				Number.MAX_VALUE,
			])
				record(() => followUpSeconds(value))
		})
		scenario("deduplication", (record) => {
			const run = source()
			record(() => requestFollowUp("chat", run.assistantMessageId, "first", 60))
			record(() => requestFollowUp("chat", run.assistantMessageId, "latest", 0))
			record(() => requestFollowUp("chat", run.assistantMessageId, "first", 500))
			record(read)
			finishRun(run, "done")
			record(runFollowUpTick)
			record(runFollowUpTick)
			record(read)
		})
		scenario("completion", (record) => {
			const run = source()
			requestFollowUp("chat", run.assistantMessageId, "choice", 0.5)
			vi.setSystemTime(20000)
			record(runFollowUpTick)
			record(read)
			finishRun(run, "done")
			const jobs = getToolJobStore(),
				job = jobs.create({
					name: "read_doc",
					args: { path: "proof.md" },
					callId: "work",
					owner: { userId: run.userId, sessionId: "chat", runId: run.id, workspace: "/tmp" },
					resources: [],
					dependencies: [],
				})
			record(runFollowUpTick)
			record(read)
			vi.setSystemTime(25000)
			jobs.finish(job.id, "succeeded", { ok: true, text: "Accepted once" })
			record(runFollowUpTick)
			record(read)
			jobs.markDelivered(job.id)
			record(runFollowUpTick)
			record(read)
			vi.setSystemTime(25499)
			record(runFollowUpTick)
			vi.setSystemTime(25500)
			record(runFollowUpTick)
			record(read)
		})
		for (const change of [
			"reply",
			"queued",
			"edit",
			"receipt",
			"archive",
			"remove",
			"metadata",
			"failed",
			"cancelled",
		]) {
			scenario(change, (record) => {
				vi.setSystemTime(10000)
				const run = source()
				requestFollowUp("chat", run.assistantMessageId, "choice", 1)
				finishRun(run, change === "failed" ? "error" : change === "cancelled" ? "cancelled" : "done")
				record(runFollowUpTick)
				if (change === "reply") chatStore().appendMessage("chat", "user", normalizeContent("I am back"))
				if (change === "queued")
					queueChatMessage({
						sessionId: "chat",
						requestId: "queued-user",
						content: normalizeContent("I am back"),
					})
				if (change === "edit" || change === "receipt")
					chatStore().updateMessage("chat", run.assistantMessageId, (m) => {
						if (change === "edit") m.content = normalizeContent("Edited")
						else
							m.content.parts.push({
								type: "tool_result",
								id: "late",
								name: "read_doc",
								result: "Runtime observation",
							})
					})
				if (["archive", "remove", "metadata"].includes(change))
					chatStore().update("chat", (chat) => {
						if (change === "archive") chat.metadata.archived_at = Date.now()
						if (change === "remove")
							chat.messages = chat.messages.filter((m) => m.id !== run.assistantMessageId)
						if (change === "metadata")
							chat.metadata.meta.system = {
								kind: "autonomy",
								autonomyKind: "generic",
								ownerUserId: run.userId,
							}
					})
				record(read)
				vi.setSystemTime(11000)
				record(runFollowUpTick)
				record(read)
			})
		}
		scenario("claimed", (record) => {
			vi.setSystemTime(10000)
			const run = source()
			requestFollowUp("chat", run.assistantMessageId, "choice", 0)
			finishRun(run, "done")
			fixtureFollowUp(chatStore(), { ...read()!, status: "claimed", runId: "retained-run" })
			record(runFollowUpTick)
			record(runFollowUpTick)
			record(read)
			fixtureFollowUp(chatStore(), { ...read()!, status: "claimed", runId: "placeholder-run" })
			chatStore().appendMessage("chat", "assistant", normalizeContent(""), { requestId: "run:placeholder-run" })
			record(runFollowUpTick)
			record(read)
		})
		scenario("huge", (record) => {
			vi.setSystemTime(10000)
			const run = source()
			requestFollowUp("chat", run.assistantMessageId, "choice", Number.MAX_VALUE)
			finishRun(run, "done")
			record(runFollowUpTick)
			record(read)
		})
		scenario("provenance", (record) => {
			vi.setSystemTime(10000)
			const run = source()
			record(() => followUpAvailable("chat"))
			record(() => requestFollowUp("chat", run.assistantMessageId + 1, "bad", 0))
			finishRun(run, "done")
			record(() => requestFollowUp("chat", run.assistantMessageId, "bad", 0))
			record(() => followUpSourceHash(chatStore().messages("chat")[1]))
		})
		const fixture = "packages/conversations/testdata/follow-up-predecessor.json"
		interface Snapshot {
			name: string
			results: { value: unknown }[]
			calls: { at: number }[]
			files: Record<string, { text: string; mode: number }>
		}
		const predecessor = (JSON.parse(readFileSync(fixture, "utf8")) as { cases: Snapshot[] }).cases
		const actual = cases as Snapshot[]
		expect(actual.filter((c) => !["completion", "queued"].includes(c.name))).toEqual(
			predecessor.filter((c) => !["completion", "queued"].includes(c.name)),
		)
		// Queue acceptance and cancellation now publish atomically, removing one write.
		// Keep every captured result and byte identical apart from that one revision.
		const queued = structuredClone(actual.find((c) => c.name === "queued")!)
		const oldQueued = predecessor.find((c) => c.name === "queued")!
		const queuedPath = "chats/chat.md"
		const revision = (value: Snapshot): number => {
			const metadata = JSON.parse(value.files[queuedPath].text.split("\n")[1]) as { revision: number }
			return metadata.revision
		}
		expect(revision(queued)).toBe(revision(oldQueued) - 1)
		queued.files[queuedPath].text = queued.files[queuedPath].text.replace(
			/"revision":\d+/,
			`"revision":${revision(oldQueued)}`,
		)
		expect(queued).toEqual(oldQueued)
		// Old sessionJobs dropped retired receipts: at25000 it incorrectly claimed a20500 deadline.
		expect(predecessor.find((c) => c.name === "completion")!.results[7].value).toMatchObject({
			dueAt: 20500,
			status: "claimed",
		})
		const fixed = actual.find((c) => c.name === "completion")!
		expect(fixed.results[6].value).toBe(500)
		expect(fixed.results[7].value).toMatchObject({ dueAt: 25500, status: "pending" })
		expect(fixed.results[8].value).toBe(1)
		expect(fixed.calls).toHaveLength(1)
		expect(fixed.calls[0].at).toBe(25500)
		expect(cases).toHaveLength(15)
	} finally {
		vi.useRealTimers()
	}
})
