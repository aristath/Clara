import { describe, expect, it, vi } from "vitest"
import * as interpretation from "./interpretation-engine"
import {
	abortActivePlaybookRun,
	acquirePlaybookRun,
	getActivePlaybookRun,
	listActivePlaybookRuns,
	PlaybookAlreadyRunningError,
} from "./run-guard"

describe("playbook-run-guard", () => {
	it("prevents a second active run for the same playbook", () => {
		const release = acquirePlaybookRun("daily-research", {
			source: "manual",
			runId: "run-1",
			title: "Daily Research",
			startedAt: 1000,
		})

		expect(getActivePlaybookRun("daily-research")).toMatchObject({
			playbookId: "daily-research",
			source: "manual",
			runId: "run-1",
			startedAt: 1000,
		})
		expect(() =>
			acquirePlaybookRun("daily-research", {
				source: "queued",
				runId: "run-2",
			}),
		).toThrow(PlaybookAlreadyRunningError)
		try {
			acquirePlaybookRun("daily-research", { source: "queued", runId: "run-2" })
		} catch (err) {
			expect(err).toBeInstanceOf(PlaybookAlreadyRunningError)
			expect((err as PlaybookAlreadyRunningError).active).not.toHaveProperty("abort")
		}

		release()
		expect(getActivePlaybookRun("daily-research")).toBeNull()
	})

	it("aborts the active run controller without exposing it publicly", () => {
		const abort = new AbortController()
		const release = acquirePlaybookRun("daily-research", {
			source: "queued",
			runId: "run-1",
			abort,
		})

		expect(getActivePlaybookRun("daily-research")).not.toHaveProperty("abort")
		expect(abortActivePlaybookRun("daily-research")).toBe(true)
		expect(abort.signal.aborted).toBe(true)
		expect(abortActivePlaybookRun("daily-research")).toBe(false)

		release()
	})

	it("allows different playbooks to run at the same time", () => {
		const releaseA = acquirePlaybookRun("playbook-a", { source: "manual", runId: "a", startedAt: 2000 })
		const releaseB = acquirePlaybookRun("playbook-b", { source: "queued", runId: "b", startedAt: 1000 })

		expect(listActivePlaybookRuns().map((run) => run.playbookId)).toEqual(["playbook-b", "playbook-a"])

		releaseA()
		releaseB()
	})

	it("can abort active work and retain a completed release while the native worker is unavailable", () => {
		const controller = new AbortController()
		const release = acquirePlaybookRun("offline", { source: "manual", runId: "first", abort: controller })
		const query = vi.spyOn(interpretation, "interpretationCall").mockImplementation(() => {
			throw new Error("native worker unavailable")
		})
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			expect(abortActivePlaybookRun("offline")).toBe(true)
			expect(controller.signal.aborted).toBe(true)
			expect(() => release()).not.toThrow()
			expect(warning).toHaveBeenCalledOnce()
		} finally {
			query.mockRestore()
			warning.mockRestore()
		}
		const next = acquirePlaybookRun("offline", { source: "queued", runId: "second" })
		release()
		expect(getActivePlaybookRun("offline")?.runId).toBe("second")
		next()
	})
})
