import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { readFileSync, writeFileSync } from "node:fs"
import { nativeImageRenderArgs } from "../../../server/native-image-test-support"
import { deleteChatMessages } from "../../../server/test-conversation-api"
import { afterEach, expect, it, vi } from "vitest"
import { runWithUserContext, currentUserId } from "../core/users"
import { createChatSession, appendChatMessage } from "./sessions"
import { abortChatRun, createPersistentChatRun, finishRun } from "./run-state"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { enqueueToolJob, stopToolJobs, waitForToolJob } from "../tools/jobs/service"

const releases: (() => void)[] = []
afterEach(async () => {
	for (const release of releases.splice(0)) release()
	await stopToolJobs()
	vi.resetAllMocks()
})

it("cancels active-run jobs through their run owner and other session work once after clearing", async () => {
	await runWithUserContext("mutation-cancellation", async () => {
		const session = createChatSession("Cancellation")
		appendChatMessage(session.id, "user", "Accepted work")
		const run = await createPersistentChatRun(session.id),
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
		expect(await abortChatRun(run)).toBe(true)
		await vi.waitFor(() => {
			expect(jobs.getMetadata(active.id)?.status).toBe("cancelled")
			expect(jobs.getMetadata(earlier.id)?.cancelRequested).toBe(true)
			expect(jobs.getMetadata(earlier.id)?.status).toBe("cancelled")
		})
		await finishRun(run, "cancelled")
	})
})

// Late successful and failed physical outcomes, with both source bindings,
// are covered by TestNativeConversationClearRetainsLateImageOutcomesWithoutResumingDiscardedContext.
it.each([true, false])(
	"retains an existing failure without resuming discarded context (message binding: %s)",
	async (messageBound) => {
		await runWithUserContext(`mutation-obsolete-failure-before-${messageBound}`, async () => {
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
			jobs.finish(job.id, "failed", { ok: false, text: "Accepted failure" })
			expect(jobs.failures(session.id)).toHaveLength(1)
			expect(await deleteChatMessages(session.id)).toBe(true)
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
		const old = await createPersistentChatRun(session.id)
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
		const marker = join(CLARA_DIR, `clear-original-${randomUUID()}`),
			processGate = marker + ".continue"
		const finishOriginal = () => writeFileSync(processGate, "continue")
		releases.push(finishOriginal)
		const originalJob = await enqueueToolJob({
			name: "image_render",
			callId: "old-independent",
			args: nativeImageRenderArgs(marker, processGate),
			resources: [],
			dependencies: [],
			owner: {
				userId: currentUserId(),
				sessionId: session.id,
				runId: "older-run",
				messageId: old.assistantMessageId,
				workspace: "/fixture",
			},
		})
		await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("x"))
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
		let newer: Awaited<ReturnType<typeof createPersistentChatRun>> | undefined
		let newerJob: string | undefined
		try {
			await saved
			await restartTestCoreOwner()
			await finishRun(old, "cancelled")
			appendChatMessage(session.id, "user", "New request after clearing")
			newer = await createPersistentChatRun(session.id)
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
			const outcome = waitForToolJob(originalJob.id)
			await expect.poll(() => jobs.getMetadata(originalJob.id)?.cancelRequested).toBe(true)
			expect(jobs.get(newerJob)?.cancelRequested).toBe(false)
			finishOriginal()
			// A cancelled real process retains uncertainty. The native port above
			// separately preserves the exact uninterruptible success contract.
			await expect(outcome).resolves.toMatchObject({
				ok: false,
				text: "The operation was aborted",
				data: { outcomeUnknown: true, image_job_id: originalJob.id },
			})
			expect(readFileSync(marker, "utf8")).toBe("x")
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
			const run = await createPersistentChatRun(session.id)
			expect(await deleteChatMessages(session.id)).toBe(true)
			await finishRun(run, status, status === "error" ? "Raced clear" : undefined)
			expect(run.status).toBe("cancelled")
			expect(chatStore().messages(session.id)).toEqual([])
		})
	},
)
