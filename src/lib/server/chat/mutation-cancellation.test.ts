import { deleteChatMessages } from "../../../server/test-conversation-api"
import { expect, it, vi } from "vitest"
const effects = vi.hoisted(() => ({ runs: [] as string[], jobs: [] as string[] }))
vi.mock("../tools/jobs/service", () => ({
	cancelRunToolJobs: (id: string) => {
		effects.runs.push(id)
		return Promise.resolve()
	},
	getToolJobExecutor: () => ({
		cancel: (id: string) => {
			effects.jobs.push(id)
			return Promise.resolve()
		},
	}),
}))
import { runWithUserContext, currentUserId } from "../core/users"
import { createChatSession, appendChatMessage } from "./sessions"
import { abortChatRun, createPersistentChatRun, finishRun } from "./run-state"
import { getToolJobStore } from "../tools/jobs/runtime-store"

it("cancels active-run jobs through their run owner and other session work once after clearing", async () => {
	await runWithUserContext("mutation-cancellation", async () => {
		const session = createChatSession("Cancellation")
		appendChatMessage(session.id, "user", "Accepted work")
		const run = createPersistentChatRun(session.id),
			jobs = getToolJobStore()
		const input = { name: "fixture", args: { accepted: true }, resources: [], dependencies: [] }
		const owner = {
			userId: run.userId,
			sessionId: session.id,
			messageId: run.assistantMessageId,
			workspace: "/fixture",
		}
		const active = jobs.create({ ...input, callId: "active", owner: { ...owner, runId: run.id } })
		const earlier = jobs.create({ ...input, callId: "earlier", owner: { ...owner, runId: "earlier-run" } })
		expect(await deleteChatMessages(session.id)).toBe(true)
		expect(jobs.get(active.id)?.cancelRequested).toBe(true)
		expect(jobs.get(earlier.id)?.args).toEqual({ accepted: true })
		expect(abortChatRun(run)).toBe(true)
		await vi.waitFor(() => {
			expect(effects.runs).toEqual([run.id])
			expect(effects.jobs).toEqual([earlier.id])
		})
		await finishRun(run, "cancelled")
	})
})

it.each([
	{ when: "before", messageBound: true },
	{ when: "after", messageBound: true },
	{ when: "before", messageBound: false },
	{ when: "after", messageBound: false },
])(
	"retains failed outcomes without resuming discarded context $when clear (message binding: $messageBound)",
	async ({ when, messageBound }) => {
		await runWithUserContext(`mutation-obsolete-failure-${when}-${messageBound}`, async () => {
			const session = createChatSession("Failure context")
			const message = appendChatMessage(session.id, "assistant", "A source being removed")!
			const jobs = getToolJobStore(),
				input = {
					name: "fixture",
					callId: "failed",
					args: { accepted: true },
					owner: {
						userId: currentUserId(),
						sessionId: session.id,
						...(messageBound ? { messageId: message.id } : {}),
						runId: "old-run",
						workspace: "/fixture",
					},
					resources: [],
					dependencies: [],
				}
			const job = jobs.create(input)
			if (when === "before") {
				jobs.finish(job.id, "failed", { ok: false, text: "Accepted failure" })
				expect(jobs.failures(session.id)).toHaveLength(1)
			}
			expect(await deleteChatMessages(session.id)).toBe(true)
			if (when === "after") {
				appendChatMessage(session.id, "user", "A newer conversation after the clear")
				jobs.finish(job.id, "failed", { ok: false, text: "Accepted failure" })
			}
			expect(jobs.getResult(job.id)?.text).toBe("Accepted failure")
			expect(jobs.create(input).id).toBe(job.id)
			expect(jobs.failures(session.id)).toEqual([])
		})
	},
)

it("does not cancel newer work when a saved clear resumes after actual Core loss", async () => {
	const { CLARA_DIR } = await import("../core/paths")
	const { domainTransport, domainObservations } = await import("../core/domain-client")
	const { GoTransportError } = await import("../core/go-engine")
	const { conversationRoutes } = await import("../../../server/test-conversation-api")
	const { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } =
		await import("../../../server/test-core-owner")
	await runWithUserContext("clear-original-stop-target", async () => {
		const session = createChatSession("Clear target")
		appendChatMessage(session.id, "user", "Old request")
		const old = createPersistentChatRun(session.id)
		const jobs = getToolJobStore()
		const job = (callId: string, runId: string, messageId: number) =>
			jobs.create({
				name: "fixture",
				callId,
				args: {},
				resources: [],
				dependencies: [],
				owner: { userId: currentUserId(), sessionId: session.id, runId, messageId, workspace: "/fixture" },
			})
		const originalJob = job("old-independent", "older-run", old.assistantMessageId)
		await enableTestCoreEffects(CLARA_DIR)
		let release!: () => void, reached!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const saved = new Promise<void>((resolve) => {
			reached = resolve
		})
		let captured: Record<string, unknown> | undefined
		interceptTestCoreEffect(async (request) => {
			const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
			if (
				captured ||
				request.action !== "domainObservations" ||
				pending?.domain !== "conversation-write" ||
				!pending.saved ||
				(pending.request as { command?: string })?.command !== "clear"
			)
				return
			captured = pending
			reached()
			await gate
		})
		const lost = domainTransport
			.async({
				domain: "_test-http",
				method: "DELETE",
				path: `/api/sessions/${session.id}/messages`,
				user: currentUserId(),
			})
			.catch((error: unknown) => error)
		let newer: ReturnType<typeof createPersistentChatRun> | undefined
		let newerJob: string | undefined
		try {
			await saved
			await restartTestCoreOwner()
			await finishRun(old, "cancelled")
			appendChatMessage(session.id, "user", "New request after clearing")
			newer = createPersistentChatRun(session.id)
			newerJob = job("new-independent", "newer-independent-run", newer.assistantMessageId).id
		} finally {
			release()
			interceptTestCoreEffect()
		}
		try {
			expect(await lost).toBeInstanceOf(GoTransportError)
			expect((captured!.request as { stopTarget: unknown }).stopTarget).toMatchObject({
				runId: old.id,
				jobs: [originalJob.id],
			})
			const { GET } = conversationRoutes("/api/sessions/[id]")
			await GET({ params: { id: session.id } } as unknown as Parameters<typeof GET>[0])
			await expect
				.poll(() => domainObservations().active.some((call) => call.callId === captured!.callId))
				.toBe(false)
			expect(newer.status).toBe("running")
			expect(newer.abort.signal.aborted).toBe(false)
			expect(effects.runs).not.toContain(newer.id)
			await expect.poll(() => effects.jobs.includes(originalJob.id)).toBe(true)
			expect(effects.jobs).not.toContain(newerJob)
			expect(jobs.get(newerJob)?.cancelRequested).toBe(false)
		} finally {
			if (newer) await finishRun(newer, "done")
		}
	})
})

it.each(["done", "error"] as const)(
	"settles a %s completion that raced a committed clear without restoring history",
	async (status) => {
		await runWithUserContext(`clear-late-completion-${status}`, async () => {
			const { chatStore } = await import("./file-store")
			const session = createChatSession("Clear late completion")
			appendChatMessage(session.id, "user", "Discard this request")
			const run = createPersistentChatRun(session.id)
			expect(await deleteChatMessages(session.id)).toBe(true)
			await finishRun(run, status, status === "error" ? "Raced clear" : undefined)
			expect(run.status).toBe("cancelled")
			expect(chatStore().messages(session.id)).toEqual([])
		})
	},
)
