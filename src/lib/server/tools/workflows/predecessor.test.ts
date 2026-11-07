import { createHash } from "node:crypto"
import { expect, it, vi } from "vitest"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { textContent } from "@clara/shared"
import { runWithUserContext, currentUserId } from "../../core/users"
import { chatStore } from "../../chat/file-store"
import { fixtureSession, fixtureMessage } from "../../chat/file-test-support"
import { queuedRecords, queueQuery } from "../../chat/queue-store"
import { createPersistentChatRun, emitRunParts, finishRun } from "../../chat/run-state"
import { getToolJobStore } from "../jobs/runtime-store"
import type { ToolJob } from "../jobs/store"
import type { ToolResult } from "../types"
import { nativeWorkflowFixture } from "./test-support"
import { startChatMessageQueue } from "../../chat/message-queue"
import { fixtureIteration } from "./test-support"
import { parseWorkflow } from "./spec"
import { workflowCall } from "./engine"
const substitute = (value: unknown, context: Record<string, unknown>) => workflowCall("substitute", { value, context })
const renderPrompt = (prompt: string, context: Record<string, unknown>) => workflowCall("render", { prompt, context })

// Capture the actual coordinator and worker admission. Execution observations
// are synthetic; the fixture never calls a model or runs a real tool.
vi.mock("../../chat/message-queue", async (original) => ({
	...(await original<typeof import("../../chat/message-queue")>()),
	startChatMessageQueue: () => undefined,
}))

function files(root: string) {
	const result: Record<string, { text: string; mode: number }> = {}
	function walk(directory: string) {
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) walk(path)
			else if (entry.isFile())
				result[relative(root, path)] = { text: readFileSync(path, "utf8"), mode: statSync(path).mode & 0o777 }
		}
	}
	walk(root)
	return result
}

it("matches actual TypeScript workflow decisions, requests and canonical records", async () => {
	vi.useFakeTimers({ toFake: ["Date"] })
	const cases: unknown[] = []
	const signal = new AbortController().signal
	async function scenario(
		name: string,
		tool: string,
		args: Record<string, unknown>,
		run: (h: {
			job: ToolJob
			poll: () => Promise<unknown>
			finish: (
				index: number,
				result?: ToolResult,
				status?: "succeeded" | "failed" | "unknown" | "cancelled",
			) => void
			worker: (index: number, text: string, status?: "done" | "failed") => Promise<void>
			record: (operation: () => unknown) => Promise<void>
		}) => Promise<void>,
	) {
		await runWithUserContext(`workflow-fixture-${name}`, async () => {
			vi.setSystemTime(10000)
			fixtureSession(chatStore(), "chat")
			fixtureMessage(chatStore(), "chat", "assistant", textContent("Parent action"), 10000)
			const jobs = getToolJobStore(),
				coordinator = nativeWorkflowFixture(jobs, (changed) => {
					if (changed) chatStore().notifyNativeSessionChange()
					startChatMessageQueue()
				})
			const job = jobs.create({
				name: tool,
				args,
				callId: "root",
				owner: {
					userId: currentUserId(),
					sessionId: "chat",
					runId: "parent",
					profile: "chat",
					workspace: "/fixture/workspace",
				},
				resources: [],
				dependencies: [],
			})
			jobs.claim(job.id)
			jobs.pending(job.id, [{ kind: "workflow", id: job.id }], coordinator.start(job))
			const events: unknown[] = []
			const record = async (operation: () => unknown) => {
				try {
					events.push({ value: structuredClone((await operation()) ?? null) })
				} catch (error) {
					events.push({ error: (error as Error).message })
				}
			}
			const poll = async () => {
				const value = await coordinator.poll(jobs.get(job.id)!, signal)
				return { value, iterations: coordinator.iterations.list(job.id), jobs: jobs.list() }
			}
			const finish = (
				index: number,
				result: ToolResult = { ok: true, text: `Result ${index}`, data: { index } },
				status: "succeeded" | "failed" | "unknown" | "cancelled" = "succeeded",
			) => {
				const row = coordinator.iterations.list(job.id)[index]
				jobs.finish(row.childId!, status, result)
			}
			const worker = async (index: number, text: string, status: "done" | "failed" = "done") => {
				const row = coordinator.iterations.list(job.id)[index]
				const claim = jobs.files.request<{ run: { runId: string } }>("queuePlan", {
					sessionId: row.sessionId,
					privateEnabled: true,
				}).run
				const run = await createPersistentChatRun(row.sessionId!, claim.runId)
				await emitRunParts(run, [{ type: "text", text }])
				void (await finishRun(
					run,
					status === "done" ? "done" : "error",
					status === "failed" ? "Offline" : undefined,
				))
				queueQuery("finish", { id: row.queueId, runId: run.id, status: run.status, error: run.error })
			}
			await run({ job, poll, finish, worker, record })
			const root = dirname(jobs.root)
			const ids = new Map<string, string>()
			let normalized = JSON.stringify({ name, events, files: files(root), queue: queuedRecords() })
				.split(root)
				.join("/fixture/owner")
				.replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, (id) => {
					if (!ids.has(id)) ids.set(id, `uuid${ids.size + 1}`)
					return ids.get(id)!
				})
			// Hashes of later worker prompts contain the preceding random session ID.
			// Check the original hash first, then normalize its derived representation.
			for (const row of queuedRecords()) {
				const message = chatStore()
					.read(row.session_id)
					?.messages.find((message) => message.id === row.message_id)
				if (!message || !row.content_hash) continue
				const payload = JSON.stringify(message.content)
				expect(createHash("sha256").update(payload).digest("hex")).toBe(row.content_hash)
				const stable = payload.replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, (id) =>
					ids.get(id)!,
				)
				const hash = createHash("sha256").update(stable).digest("hex")
				normalized = normalized.split(row.content_hash).join(hash)
			}
			cases.push(JSON.parse(normalized))
		})
	}
	try {
		const specifications: unknown[] = []
		for (const [name, args] of [
			[
				"foreach",
				{
					items: [{ id: 2 }, true],
					concurrency: 2,
					body: { tool: "fixture", args: { item: { $loop: "item" } } },
				},
			],
			[
				"repeat",
				{ count: "2", interval_seconds: "0.25", body: { prompt: "At {{index}}", reasoning_effort: "xhigh" } },
			],
			[
				"spawn_clara_agent",
				{ prompt: "Literal {{item}}", agent: "helper", system_prompt: "Additional", reasoning_effort: "low" },
			],
			["consult_magi", { prompt: "Review 🌿", reasoning_effort: "xhigh" }],
			["foreach", { items: [], concurrency: 0, body: { tool: "fixture" } }],
			["foreach", { items: [], concurrency: 65, body: { tool: "fixture" } }],
			["foreach", { items: [], concurrency: 2, body: { prompt: "{{previous}}" } }],
			["repeat", { count: 1.5, body: { tool: "fixture" } }],
			["repeat", { until: { path: "data.done", equals: true }, body: { tool: "fixture" } }],
			[
				"repeat",
				{ count: 1, max_iterations: 2, until: { path: "data.done", equals: true }, body: { tool: "fixture" } },
			],
			["repeat", { count: 1, interval_seconds: -1, body: { tool: "fixture" } }],
			["spawn_clara_agent", { tool: "fixture" }],
		] as [string, Record<string, unknown>][]) {
			try {
				specifications.push({ name, args, value: parseWorkflow(name, args) })
			} catch (error) {
				specifications.push({ name, args, error: (error as Error).message })
			}
		}
		const context = { item: { id: 2, values: [true, "🌿"] }, index: 1, previous: { data: { cursor: "next" } } }
		cases.push({
			name: "specifications",
			specifications,
			substitution: substitute(
				{ item: { $loop: "item" }, previous: { $loop: "previous.data.cursor" }, literal: "{{item}}" },
				context,
			),
			prompt: renderPrompt("{{item.id}} {{index}} {{item.values}}", context),
		})
		await scenario("empty", "foreach", { items: [], body: { tool: "fixture" } }, async (h) => {
			await h.record(h.poll)
		})
		await scenario(
			"sequential",
			"foreach",
			{ items: [{ id: 1 }, { id: 2 }], body: { tool: "fixture", args: { id: { $loop: "item.id" } } } },
			async (h) => {
				await h.record(h.poll)
				await h.record(h.poll)
				h.finish(0)
				await h.record(h.poll)
				h.finish(1)
				await h.record(h.poll)
			},
		)
		await scenario(
			"parallel",
			"foreach",
			{ items: [1, 2, 3], concurrency: 2, body: { tool: "fixture", args: { item: { $loop: "item" } } } },
			async (h) => {
				await h.record(h.poll)
				await h.record(h.poll)
				h.finish(1)
				await h.record(h.poll)
				h.finish(0)
				h.finish(2)
				await h.record(h.poll)
			},
		)
		await scenario(
			"repeat",
			"repeat",
			{ count: 2, body: { tool: "fixture", args: { previous: { $loop: "previous" } } } },
			async (h) => {
				await h.record(h.poll)
				h.finish(0, {
					ok: true,
					text: "First",
					data: { cursor: "next" },
					attachments: [{ assetId: "asset", filename: "first.png" }],
				})
				await h.record(h.poll)
				h.finish(1, {
					ok: true,
					text: "Second",
					attachments: [{ assetId: "asset", filename: "second.png" }],
					artifacts: [{ type: "file", path: "/fixture/result" }],
				})
				await h.record(h.poll)
			},
		)
		await scenario(
			"until",
			"repeat",
			{ max_iterations: 3, until: { path: "data.done", equals: { a: 1, b: [true] } }, body: { tool: "fixture" } },
			async (h) => {
				await h.record(h.poll)
				h.finish(0, { ok: true, text: "Continue", data: { done: false } })
				await h.record(h.poll)
				h.finish(1, { ok: true, text: "Done", data: { done: { b: [true], a: 1 } } })
				await h.record(h.poll)
			},
		)
		await scenario(
			"interval",
			"repeat",
			{ count: 2, interval_seconds: 0.5, body: { tool: "fixture" } },
			async (h) => {
				await h.record(h.poll)
				h.finish(0)
				await h.record(h.poll)
				vi.setSystemTime(10499)
				await h.record(h.poll)
				vi.setSystemTime(10500)
				await h.record(h.poll)
				h.finish(1)
				await h.record(h.poll)
			},
		)
		for (const on_error of ["stop", "continue"])
			await scenario(
				`error-${on_error}`,
				"repeat",
				{ count: 2, on_error, body: { tool: "fixture" } },
				async (h) => {
					await h.record(h.poll)
					h.finish(0, { ok: false, text: "Unavailable" }, "unknown")
					await h.record(h.poll)
					if (on_error === "continue") {
						h.finish(1)
						await h.record(h.poll)
					}
				},
			)
		await scenario(
			"substitution-failure",
			"foreach",
			{
				items: [1, 2, 3],
				concurrency: 3,
				body: { tool: "fixture", args: { missing: { $loop: "item.missing" } } },
			},
			async (h) => {
				await h.record(h.poll)
				await h.record(h.poll)
			},
		)
		await scenario("cancel", "foreach", { items: [1, 2], body: { tool: "fixture" } }, async (h) => {
			await h.record(h.poll)
			getToolJobStore().requestCancellation(h.job.id)
			await h.record(h.poll)
			h.finish(0)
			await h.record(h.poll)
		})
		for (const ending of ["approve", "contradict", "invalid"])
			await scenario(
				`magi-${ending}`,
				"consult_magi",
				{ prompt: "Full proposal 🌿", reasoning_effort: "xhigh" },
				async (h) => {
					for (let index = 0; index < 3; index++) {
						await h.record(h.poll)
						h.finish(index, {
							ok: true,
							text:
								ending === "invalid" && index === 1
									? "No vote"
									: `Full analysis ${index}.\nVOTE: ${index === 1 ? "reject" : "approve"}\nREASONING: Preserved evidence.`,
						})
					}
					await h.record(h.poll)
					if (ending !== "invalid") {
						h.finish(3, {
							ok: true,
							text: `CONSENSUS: ${ending === "approve" ? "approve" : "reject"}\nTALLY: 2/3`,
						})
						await h.record(h.poll)
					}
				},
			)
		await scenario("cancel-before-admission", "repeat", { count: 2, body: { tool: "fixture" } }, async (h) => {
			fixtureIteration(getToolJobStore(), h.job.id, 0)
			getToolJobStore().requestCancellation(h.job.id)
			await h.record(h.poll)
		})
		await scenario(
			"missing-condition",
			"repeat",
			{ max_iterations: 2, until: { path: "data.missing", equals: true }, body: { tool: "fixture" } },
			async (h) => {
				await h.record(h.poll)
				h.finish(0)
				await h.record(h.poll)
			},
		)
		await scenario("worker-failed", "spawn_clara_agent", { prompt: "Work" }, async (h) => {
			await h.record(h.poll)
			await h.worker(0, "Partial", "failed")
			await h.record(h.poll)
			await h.record(h.poll)
		})
		for (const mode of ["single", "repeat", "foreach"])
			await scenario(
				`worker-${mode}`,
				mode === "single" ? "spawn_clara_agent" : mode,
				mode === "single"
					? { prompt: "Literal {{item}}", agent: "helper", system_prompt: "Extra", reasoning_effort: "xhigh" }
					: {
							count: 2,
							items: [{ id: 1 }, { id: 2 }],
							body: {
								prompt: "Work {{index}} {{previous}}",
								agent: "helper",
								system_prompt: "Extra",
								reasoning_effort: "low",
							},
						},
				async (h) => {
					await h.record(h.poll)
					await h.record(h.poll)
					await h.worker(0, '<think>Private</think>Visible answer\n```json\n{"done":true}\n```')
					await h.record(h.poll)
					if (mode !== "single") {
						await h.worker(1, "Second answer")
						await h.record(h.poll)
					}
				},
			)
	} finally {
		vi.useRealTimers()
	}
	const path = join(process.cwd(), "packages/conversations/testdata/workflow-predecessor.json")
	const predecessor = JSON.parse(readFileSync(path, "utf8")) as { files?: Record<string, { text: string }> }[]
	const comparable = structuredClone(cases) as typeof predecessor
	for (const [index, scenario] of comparable.entries())
		for (const [name, file] of Object.entries(scenario.files ?? {})) {
			if (!name.endsWith(".md")) continue
			const saved = predecessor[index].files![name].text
			const registeredRuns = (file.text.match(/<!-- clara:run -->/g) ?? []).length
			const before = (JSON.parse(saved.split("\n")[1]) as { revision: number }).revision
			const after = (JSON.parse(file.text.split("\n")[1]) as { revision: number }).revision
			// Each captured worker combines registration (-1), publishes its batch (+1),
			// then combines completion (-1). Everything else remains byte-for-byte equal.
			expect(before - after, `${index}/${name} lifecycle publications`).toBe(registeredRuns)
			file.text = file.text.replace(/"revision":\d+/, `"revision":${before}`)
		}
	expect(comparable).toEqual(predecessor)
}, 30000)
