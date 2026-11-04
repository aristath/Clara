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
import { createChatSession, appendChatMessage, deleteChatMessages } from "./sessions"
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
		expect(deleteChatMessages(session.id)).toBe(true)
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
	({ when, messageBound }) => {
		runWithUserContext(`mutation-obsolete-failure-${when}-${messageBound}`, () => {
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
			expect(deleteChatMessages(session.id)).toBe(true)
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
