import { describe, expect, it } from "vitest"
import {
	abortActiveTaskRun,
	acquireTaskRun,
	getActiveTaskRun,
	listActiveTaskRuns,
	TaskAlreadyRunningError,
} from "./run-guard"

describe("task-run-guard", () => {
	it("prevents a second active run for the same task", () => {
		const release = acquireTaskRun("daily-research", {
			source: "manual",
			runId: "run-1",
			title: "Daily Research",
			startedAt: 1000,
		})

		expect(getActiveTaskRun("daily-research")).toMatchObject({
			taskId: "daily-research",
			source: "manual",
			runId: "run-1",
			startedAt: 1000,
		})
		expect(() =>
			acquireTaskRun("daily-research", {
				source: "scheduled",
				runId: "run-2",
			}),
		).toThrow(TaskAlreadyRunningError)
		try {
			acquireTaskRun("daily-research", { source: "scheduled", runId: "run-2" })
		} catch (err) {
			expect(err).toBeInstanceOf(TaskAlreadyRunningError)
			expect((err as TaskAlreadyRunningError).active).not.toHaveProperty("abort")
		}

		release()
		expect(getActiveTaskRun("daily-research")).toBeNull()
	})

	it("aborts the active run controller without exposing it publicly", () => {
		const abort = new AbortController()
		const release = acquireTaskRun("daily-research", {
			source: "scheduled",
			runId: "run-1",
			abort,
		})

		expect(getActiveTaskRun("daily-research")).not.toHaveProperty("abort")
		expect(abortActiveTaskRun("daily-research")).toBe(true)
		expect(abort.signal.aborted).toBe(true)
		expect(abortActiveTaskRun("daily-research")).toBe(false)

		release()
	})

	it("allows different tasks to run at the same time", () => {
		const releaseA = acquireTaskRun("task-a", { source: "manual", runId: "a", startedAt: 2000 })
		const releaseB = acquireTaskRun("task-b", { source: "scheduled", runId: "b", startedAt: 1000 })

		expect(listActiveTaskRuns().map((run) => run.taskId)).toEqual(["task-b", "task-a"])

		releaseA()
		releaseB()
	})
})
