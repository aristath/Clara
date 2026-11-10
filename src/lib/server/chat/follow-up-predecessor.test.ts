import { conversationStateQuery } from "./state-engine"
import { expect, it, vi } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { parseMarkdownChat, serializeMarkdownChat } from "./markdown"
import { normalizeContent } from "@clara/shared"
import type { ChatRequestBody } from "./runner"
const harness = vi.hoisted(() => ({ calls: [] as unknown[] }))
vi.mock("./runner", async () => {
	const state = await import("./run-state")
	return {
		...state,
		startPersistentChatRun: async (body: ChatRequestBody & { sessionId: string }, runId?: string) => {
			harness.calls.push({ body, runId, at: Date.now() })
			const run = await state.createPersistentChatRun(body.sessionId, runId)
			await state.emitRunParts(run, [{ type: "text", text: "A later thought 🌿" }])
			void (await state.finishRun(run, "done"))
			return { run, completion: Promise.resolve() }
		},
	}
})
import { runWithUserContext, userDataDir } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureFollowUp, fixtureMessage } from "./file-test-support"
import { createPersistentChatRun, emitRunParts, finishRun } from "./run-state"
import { followUpSeconds, requestFollowUp, collectFollowUpPlans } from "./follow-up.test-support"
import { readFollowUp, followUpSourceHash } from "./follow-up.test-support"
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
it("matches captured TypeScript follow-up decisions, requests and canonical bytes", async () => {
	vi.useFakeTimers()
	vi.setSystemTime(10000)
	const cases: unknown[] = []
	async function scenario(name: string, run: (record: (fn: () => unknown) => Promise<unknown>) => Promise<void>) {
		await runWithUserContext(`follow-fixture-${name}`, async () => {
			harness.calls = []
			const results: unknown[] = []
			const record = async (fn: () => unknown) => {
				try {
					const value = await fn()
					results.push({ value: value ?? null })
					return value
				} catch (e) {
					results.push({ error: (e as Error).message })
					return undefined
				}
			}
			await run(record)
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
	async function source() {
		fixtureSession(chatStore(), "chat", "A conversation", 1000)
		fixtureMessage(chatStore(), "chat", "user", "Give me a moment.", Date.now())
		const run = await createPersistentChatRun("chat", "source-run")
		await emitRunParts(run, [{ type: "text", text: "Take your time. Ελληνικά 🌿" }])
		return run
	}
	const read = () => readFollowUp(chatStore().directory, "chat")
	try {
		await scenario("normalization", async (record) => {
			await source()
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
				await record(() => followUpSeconds(value))
		})
		await scenario("deduplication", async (record) => {
			const run = await source()
			await record(() => requestFollowUp("chat", run.assistantMessageId, "first", 60))
			await record(() => requestFollowUp("chat", run.assistantMessageId, "latest", 0))
			await record(() => requestFollowUp("chat", run.assistantMessageId, "first", 500))
			await record(read)
			void (await finishRun(run, "done"))
			await record(collectFollowUpPlans)
			await record(collectFollowUpPlans)
			await record(read)
		})
		await scenario("completion", async (record) => {
			const run = await source()
			requestFollowUp("chat", run.assistantMessageId, "choice", 0.5)
			vi.setSystemTime(20000)
			await record(collectFollowUpPlans)
			await record(read)
			void (await finishRun(run, "done"))
			const jobs = getToolJobStore(),
				job = jobs.create({
					name: "read_doc",
					args: { path: "proof.md" },
					callId: "work",
					owner: { userId: run.userId, sessionId: "chat", runId: run.id, workspace: "/tmp" },
					resources: [],
					dependencies: [],
				})
			await record(collectFollowUpPlans)
			await record(read)
			vi.setSystemTime(25000)
			jobs.finish(job.id, "succeeded", { ok: true, text: "Accepted once" })
			await record(collectFollowUpPlans)
			await record(read)
			jobs.markDelivered(job.id)
			await record(collectFollowUpPlans)
			await record(read)
			vi.setSystemTime(25499)
			await record(collectFollowUpPlans)
			vi.setSystemTime(25500)
			await record(collectFollowUpPlans)
			await record(read)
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
			await scenario(change, async (record) => {
				vi.setSystemTime(10000)
				const run = await source()
				requestFollowUp("chat", run.assistantMessageId, "choice", 1)
				void (await finishRun(
					run,
					change === "failed" ? "error" : change === "cancelled" ? "cancelled" : "done",
				))
				await record(collectFollowUpPlans)
				if (change === "reply") chatStore().appendMessage("chat", "user", normalizeContent("I am back"))
				if (change === "queued")
					await queueChatMessage({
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
				await record(read)
				vi.setSystemTime(11000)
				await record(collectFollowUpPlans)
				await record(read)
			})
		}
		await scenario("claimed", async (record) => {
			vi.setSystemTime(10000)
			const run = await source()
			requestFollowUp("chat", run.assistantMessageId, "choice", 0)
			void (await finishRun(run, "done"))
			fixtureFollowUp(chatStore(), { ...read()!, status: "claimed", runId: "retained-run" })
			await record(collectFollowUpPlans)
			await record(collectFollowUpPlans)
			await record(read)
			fixtureFollowUp(chatStore(), { ...read()!, status: "claimed", runId: "placeholder-run" })
			chatStore().appendMessage("chat", "assistant", normalizeContent(""), { requestId: "run:placeholder-run" })
			await record(collectFollowUpPlans)
			await record(read)
		})
		await scenario("huge", async (record) => {
			vi.setSystemTime(10000)
			const run = await source()
			requestFollowUp("chat", run.assistantMessageId, "choice", Number.MAX_VALUE)
			void (await finishRun(run, "done"))
			await record(collectFollowUpPlans)
			await record(read)
		})
		await scenario("provenance", async (record) => {
			vi.setSystemTime(10000)
			const run = await source()
			await record(() =>
				conversationStateQuery("follow-up", {
					command: "available",
					directory: chatStore().directory,
					id: "chat",
					locked: false,
				}),
			)
			await record(() => requestFollowUp("chat", run.assistantMessageId + 1, "bad", 0))
			void (await finishRun(run, "done"))
			await record(() => requestFollowUp("chat", run.assistantMessageId, "bad", 0))
			await record(() => followUpSourceHash(chatStore().messages("chat")[1]))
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
		// Preserve the capture. Assert every changed publication count, then
		// compare every remaining result, request, source byte and mode.
		const reductions: Record<string, number> = {
			normalization: 0,
			deduplication: 2,
			completion: 3,
			reply: 1,
			queued: 2,
			edit: 1,
			receipt: 2,
			archive: 1,
			remove: 1,
			metadata: 1,
			failed: 1,
			cancelled: 1,
			claimed: 2,
			huge: 1,
			provenance: 1,
		}
		const expected = structuredClone(predecessor)
		for (const [index, row] of expected.entries()) {
			for (const [file, value] of Object.entries(row.files)) {
				if (!file.endsWith(".md")) continue
				const chat = parseMarkdownChat(value.text),
					current = parseMarkdownChat(actual[index].files[file].text)
				expect(serializeMarkdownChat(chat)).toBe(value.text)
				expect(Number(chat.metadata.revision) - Number(current.metadata.revision), row.name).toBe(
					reductions[row.name],
				)
				chat.metadata.revision = current.metadata.revision
				if (row.name === "reply") {
					const reply = chat.messages.at(-1)!
					expect(reply).toMatchObject({ id: 4, role: "user", content: normalizeContent("I am back") })
					expect(current.messages.at(-1)!.request_id).toBe("mutation:uuid1")
					reply.request_id = "mutation:uuid1"
				}
				if (row.name === "normalization") {
					expect(chat.messages[1].content.parts).toEqual([])
					chat.messages[1].content = normalizeContent("Take your time. Ελληνικά 🌿")
				}
				if (row.name === "completion") {
					const follow = chat.state!.followUp as Record<string, unknown>
					expect(follow).toMatchObject({ dueAt: 20500, status: "finished" })
					Object.assign(follow, { dueAt: 25500, status: "claimed" })
					const run = chat.state!.runs!.uuid1 as Record<string, unknown>
					expect(run).toMatchObject({ createdAt: 25000, updatedAt: 25000 })
					Object.assign(run, { createdAt: 25500, updatedAt: 25500 })
				}
				value.text = serializeMarkdownChat(chat)
			}
			if (row.name === "completion") {
				// The earlier job-ledger migration repaired a predecessor defect:
				// follow-up time starts after accepted work completes, not before.
				expect(row.results[7].value).toMatchObject({ dueAt: 20500, status: "claimed" })
				row.results[6].value = 500
				const pending = row.results[7].value as Record<string, unknown>
				Object.assign(pending, { dueAt: 25500, status: "pending" })
				delete pending.runId
				row.results[8].value = 1
				Object.assign(row.results[10].value as object, { dueAt: 25500, status: "claimed" })
				expect(row.calls).toHaveLength(1)
				expect(row.calls[0].at).toBe(25000)
				row.calls[0].at = 25500
			}
		}
		expect(actual).toEqual(expected)

		expect(cases).toHaveLength(15)
	} finally {
		vi.useRealTimers()
	}
})
