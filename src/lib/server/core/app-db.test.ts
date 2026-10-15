import { describe, it, expect } from "vitest"
import { createAppDb } from "./app-db"
import { initializeAppSchema } from "./app-db/schema"

describe("createAppDb", () => {
	it("round-trips structured and legacy inputs through durable queue recovery", () => {
		const app = createAppDb(":memory:")
		try {
			const inputs = {
				sources: [{ session_id: "chat", message_id: 7 }],
				options: { flags: [true, null, 4] },
				legacy: '[{"id":1}]',
			}
			app.enqueueWorkItem({
				id: "structured",
				scheduleId: "test",
				playbookId: "capture",
				runAsUserId: "user-1",
				inputs,
			})
			app.createPlaybookRun({
				id: "structured",
				playbookId: "capture",
				mode: "manual",
				runAsUserId: "user-1",
				inputs,
				workItemId: "structured",
			})
			app.claimNextWorkItem()
			app.markWorkItemRunning("structured")
			app.recoverInterruptedWorkItems()
			app.recoverInterruptedPlaybookRuns()
			expect(app.getPlaybookRun("structured")?.inputs).toEqual(inputs)
			expect(app.claimNextWorkItem()?.inputs).toEqual(inputs)
		} finally {
			app.db.close()
		}
	})
	it("stores global app settings as JSON", () => {
		const handle = createAppDb(":memory:")

		handle.setAppSetting("scheduler", { maxConcurrency: 1 }, 1000)

		expect(handle.getAppSetting("scheduler")).toEqual({ maxConcurrency: 1 })
		expect(handle.getAppSetting("missing")).toBeNull()
	})

	it("creates a durable queue without scheduler tables", () => {
		const app = createAppDb(":memory:")
		try {
			expect(
				app.db
					.prepare("SELECT name FROM sqlite_master WHERE name IN ('scheduled_tasks', 'scheduled_task_state')")
					.all(),
			).toEqual([])
			expect(app.db.pragma("foreign_key_list(work_queue)")).toEqual([])
		} finally {
			app.db.close()
		}
	})

	it("claims only eligible queued work, preferring higher priority then older rows", () => {
		const handle = createAppDb(":memory:")

		handle.enqueueWorkItem(
			{
				id: "future",
				scheduleId: "task",
				playbookId: "research-task",
				runAsUserId: "user-1",
				title: "Future work",
				inputs: { symbol: "AIR.EU" },
				dedupeKey: "research-task:AIR.EU",
				priority: 100,
				reasoningEffort: "xhigh",
				eligibleAt: 9000,
			},
			1000,
		)
		handle.enqueueWorkItem(
			{ id: "old-low", scheduleId: "task", playbookId: "research-task", runAsUserId: "user-1", priority: 1 },
			1100,
		)
		handle.enqueueWorkItem(
			{ id: "new-high", scheduleId: "task", playbookId: "research-task", runAsUserId: "user-1", priority: 5 },
			1200,
		)

		expect(handle.getActiveWorkItemForSchedule("task")).toMatchObject({
			id: "future",
			title: "Future work",
			inputs: { symbol: "AIR.EU" },
			dedupeKey: "research-task:AIR.EU",
			reasoningEffort: "xhigh",
		})
		expect(handle.getActiveWorkItemForPlaybook("research-task")).toMatchObject({
			id: "future",
			title: "Future work",
		})
		expect(handle.getActiveWorkItemByDedupeKey("research-task:AIR.EU")).toMatchObject({ id: "future" })
		expect(handle.claimNextWorkItem(2000)).toMatchObject({
			id: "new-high",
			status: "claimed",
			claimedAt: 2000,
		})
		expect(handle.claimNextWorkItem(2001)).toMatchObject({
			id: "old-low",
			status: "claimed",
			claimedAt: 2001,
		})
		expect(handle.claimNextWorkItem(2002)).toBeNull()
	})

	it("deduplicates active work items by dedupe key", () => {
		const handle = createAppDb(":memory:")

		const first = handle.enqueueWorkItem(
			{
				id: "first",
				scheduleId: "task",
				playbookId: "research-task",
				runAsUserId: "user-1",
				dedupeKey: "research-task:one",
			},
			1000,
		)
		const duplicate = handle.enqueueWorkItem(
			{
				id: "second",
				scheduleId: "task",
				playbookId: "research-task",
				runAsUserId: "user-1",
				dedupeKey: "research-task:one",
			},
			1001,
		)
		expect(duplicate.id).toBe(first.id)
		expect(handle.listWorkItems()).toHaveLength(1)

		handle.claimNextWorkItem(1100)
		handle.finishWorkItem("first", "done", null, 1200)
		const next = handle.enqueueWorkItem(
			{
				id: "second",
				scheduleId: "task",
				playbookId: "research-task",
				runAsUserId: "user-1",
				dedupeKey: "research-task:one",
			},
			1300,
		)
		expect(next.id).toBe("second")
		expect(handle.listWorkItems()).toHaveLength(2)
	})

	it("marks claimed work running and then finished", () => {
		const handle = createAppDb(":memory:")
		handle.enqueueWorkItem(
			{ id: "work", scheduleId: "task", playbookId: "research-task", runAsUserId: "user-1" },
			1000,
		)
		handle.claimNextWorkItem(1100)

		expect(handle.markWorkItemRunning("work", 1200)).toMatchObject({
			id: "work",
			status: "running",
			startedAt: 1200,
		})
		expect(handle.finishWorkItem("work", "error", "timed out", 1300)).toMatchObject({
			id: "work",
			status: "error",
			finishedAt: 1300,
			error: "timed out",
		})
		expect(handle.markWorkItemRunning("work", 1400)).toBeNull()
		expect(handle.finishWorkItem("work", "done", null, 1500)).toBeNull()
	})

	it("requeues claimed and running work left behind by a restart", () => {
		const handle = createAppDb(":memory:")
		handle.enqueueWorkItem(
			{ id: "claimed", scheduleId: "task", playbookId: "research-task", runAsUserId: "user-1" },
			1000,
		)
		handle.enqueueWorkItem(
			{ id: "queued", scheduleId: "task", playbookId: "research-task", runAsUserId: "user-1" },
			1001,
		)
		handle.claimNextWorkItem(1100)

		expect(handle.listRunningWorkItems()).toMatchObject([{ id: "claimed", status: "claimed" }])
		expect(handle.recoverInterruptedWorkItems(2000)).toEqual([{ id: "claimed", scheduleId: "task" }])
		expect(handle.listWorkItems()).toMatchObject([
			{
				id: "claimed",
				status: "queued",
				claimedAt: null,
				startedAt: null,
				finishedAt: null,
				error: "Process restarted before this playbook work finished; queued to resume",
			},
			{ id: "queued", status: "queued", finishedAt: null },
		])
	})

	it("stores durable playbook runs in app-level state", () => {
		const handle = createAppDb(":memory:")

		const run = handle.createPlaybookRun(
			{
				id: "run-1",
				playbookId: "daily-research",
				playbookHash: "sha256:abc",
				mode: "manual",
				triggeringUserId: "user-1",
				runAsUserId: "user-1",
				title: "Daily research",
				inputs: { symbol: "AIR.EU" },
			},
			1000,
		)

		expect(run).toMatchObject({
			id: "run-1",
			playbookId: "daily-research",
			playbookHash: "sha256:abc",
			mode: "manual",
			triggeringUserId: "user-1",
			runAsUserId: "user-1",
			title: "Daily research",
			status: "queued",
			inputs: { symbol: "AIR.EU" },
			outputArtifacts: [],
			createdAt: 1000,
			updatedAt: 1000,
		})

		expect(
			handle.updatePlaybookRun(
				"run-1",
				{
					status: "running",
					currentStepId: "fetch",
					startedAt: 1100,
				},
				1100,
			),
		).toMatchObject({
			status: "running",
			currentStepId: "fetch",
			startedAt: 1100,
			updatedAt: 1100,
		})

		expect(
			handle.updatePlaybookRun(
				"run-1",
				{
					status: "succeeded",
					currentStepId: null,
					completedAt: 2000,
					outputArtifacts: [{ path: "tasks/daily-research/result.json" }],
				},
				2000,
			),
		).toMatchObject({
			status: "succeeded",
			currentStepId: null,
			completedAt: 2000,
			outputArtifacts: [{ path: "tasks/daily-research/result.json" }],
		})

		expect(handle.listPlaybookRuns()).toMatchObject([{ id: "run-1", status: "succeeded" }])
	})

	it("stores durable playbook run steps with resume and idempotency metadata", () => {
		const handle = createAppDb(":memory:")
		handle.createPlaybookRun(
			{
				id: "run-1",
				playbookId: "daily-research",
				mode: "scheduled",
				runAsUserId: "user-1",
			},
			1000,
		)

		expect(
			handle.upsertPlaybookRunStep(
				{
					runId: "run-1",
					stepId: "store-memory",
					stepType: "prompt",
					status: "running",
					inputArtifacts: [{ path: "article.md" }],
					timeoutSeconds: 360,
					retryCount: 1,
					requiresLlm: true,
					waitedForIdle: true,
					resumePolicy: "idempotent",
					idempotencyKey: "memory:abc",
					startedAt: 1100,
				},
				1100,
			),
		).toMatchObject({
			runId: "run-1",
			stepId: "store-memory",
			stepType: "prompt",
			status: "running",
			inputArtifacts: [{ path: "article.md" }],
			timeoutSeconds: 360,
			retryCount: 1,
			requiresLlm: true,
			waitedForIdle: true,
			resumePolicy: "idempotent",
			idempotencyKey: "memory:abc",
			startedAt: 1100,
		})

		handle.upsertPlaybookRunStep(
			{
				runId: "run-1",
				stepId: "store-memory",
				stepType: "prompt",
				status: "succeeded",
				outputArtifacts: [{ memoryId: "mem-1" }],
				timeoutSeconds: 360,
				retryCount: 1,
				requiresLlm: true,
				waitedForIdle: true,
				resumePolicy: "idempotent",
				idempotencyKey: "memory:abc",
				completedAt: 1300,
			},
			1300,
		)

		expect(handle.getPlaybookRunStep("run-1", "store-memory")).toMatchObject({
			status: "succeeded",
			outputArtifacts: [{ memoryId: "mem-1" }],
			completedAt: 1300,
		})
		expect(handle.listPlaybookRunSteps("run-1")).toMatchObject([{ stepId: "store-memory" }])
	})

	it("preserves durable playbook run step metadata across partial updates", () => {
		const handle = createAppDb(":memory:")
		handle.createPlaybookRun(
			{
				id: "run-1",
				playbookId: "daily-research",
				mode: "scheduled",
				runAsUserId: "user-1",
			},
			1000,
		)

		handle.upsertPlaybookRunStep(
			{
				runId: "run-1",
				stepId: "fetch",
				stepType: "shell",
				status: "running",
				timeoutSeconds: 300,
				requiresLlm: false,
				waitedForIdle: false,
				startedAt: 1100,
			},
			1100,
		)

		handle.upsertPlaybookRunStep(
			{
				runId: "run-1",
				stepId: "fetch",
				stepType: "shell",
				status: "succeeded",
				completedAt: 1200,
			},
			1200,
		)

		expect(handle.getPlaybookRunStep("run-1", "fetch")).toMatchObject({
			stepType: "shell",
			status: "succeeded",
			timeoutSeconds: 300,
			requiresLlm: false,
			waitedForIdle: false,
			startedAt: 1100,
			completedAt: 1200,
		})
	})

	it("stores durable playbook run events and removes them with the run", () => {
		const handle = createAppDb(":memory:")
		handle.createPlaybookRun(
			{
				id: "run-1",
				playbookId: "daily-research",
				mode: "manual",
				runAsUserId: "user-1",
			},
			1000,
		)

		handle.appendPlaybookRunEvent("run-1", "run_start", { playbookId: "daily-research" }, null, 1000)
		handle.appendPlaybookRunEvent("run-1", "step_end", { output: "ok" }, "fetch", 1100)

		expect(handle.listPlaybookRunEvents("run-1")).toEqual([
			expect.objectContaining({
				runId: "run-1",
				stepId: null,
				eventType: "run_start",
				payload: { playbookId: "daily-research" },
				createdAt: 1000,
			}),
			expect.objectContaining({
				runId: "run-1",
				stepId: "fetch",
				eventType: "step_end",
				payload: { output: "ok" },
				createdAt: 1100,
			}),
		])

		handle.db.prepare(`DELETE FROM playbook_runs WHERE id = ?`).run("run-1")
		expect(handle.listPlaybookRunEvents("run-1")).toEqual([])
	})

	it("recovers unfinished playbook runs and their unfinished steps left behind by a restart", () => {
		const handle = createAppDb(":memory:")
		handle.enqueueWorkItem(
			{
				id: "queued-work",
				scheduleId: "playbook:task:manual",
				playbookId: "task",
				runAsUserId: "user-1",
			},
			1000,
		)
		handle.enqueueWorkItem(
			{
				id: "running-work",
				scheduleId: "playbook:task:manual",
				playbookId: "task",
				runAsUserId: "user-1",
			},
			1001,
		)
		handle.createPlaybookRun({ id: "queued", playbookId: "task", mode: "manual", runAsUserId: "user-1" }, 1000)
		handle.createPlaybookRun(
			{ id: "queued-work", playbookId: "task", mode: "manual", runAsUserId: "user-1", workItemId: "queued-work" },
			1000,
		)
		handle.createPlaybookRun(
			{
				id: "running",
				playbookId: "task",
				mode: "manual",
				runAsUserId: "user-1",
				status: "running",
				workItemId: "running-work",
			},
			1001,
		)
		handle.createPlaybookRun(
			{ id: "orphan-running", playbookId: "task", mode: "manual", runAsUserId: "user-1", status: "running" },
			1001,
		)
		handle.createPlaybookRun(
			{ id: "waiting", playbookId: "task", mode: "manual", runAsUserId: "user-1", status: "waiting" },
			1002,
		)
		handle.createPlaybookRun(
			{ id: "done", playbookId: "task", mode: "manual", runAsUserId: "user-1", status: "succeeded" },
			1003,
		)
		handle.upsertPlaybookRunStep(
			{
				runId: "queued",
				stepId: "not-started",
				stepType: "shell",
				status: "pending",
			},
			1004,
		)
		handle.upsertPlaybookRunStep(
			{
				runId: "running",
				stepId: "fetch",
				stepType: "shell",
				status: "running",
				startedAt: 1100,
			},
			1100,
		)
		handle.upsertPlaybookRunStep(
			{
				runId: "orphan-running",
				stepId: "fetch",
				stepType: "shell",
				status: "running",
				startedAt: 1100,
			},
			1100,
		)
		handle.upsertPlaybookRunStep(
			{
				runId: "running",
				stepId: "done-step",
				stepType: "shell",
				status: "succeeded",
				startedAt: 1110,
				completedAt: 1120,
			},
			1120,
		)
		handle.upsertPlaybookRunStep(
			{
				runId: "waiting",
				stepId: "llm",
				stepType: "prompt",
				status: "waiting",
				startedAt: 1200,
				requiresLlm: true,
				waitedForIdle: true,
			},
			1200,
		)

		const recoveredRuns = handle.recoverInterruptedPlaybookRuns(2000)
		expect(recoveredRuns).toHaveLength(4)
		expect(recoveredRuns).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "running", status: "queued", completedAt: null }),
				expect.objectContaining({ id: "queued", status: "interrupted", completedAt: 2000 }),
				expect.objectContaining({ id: "orphan-running", status: "interrupted", completedAt: 2000 }),
				expect.objectContaining({ id: "waiting", status: "interrupted", completedAt: 2000 }),
			]),
		)
		expect(handle.getPlaybookRun("queued-work")).toMatchObject({ status: "queued", completedAt: null })
		expect(handle.getPlaybookRun("running")).toMatchObject({
			status: "queued",
			currentStepId: null,
			completedAt: null,
			error: "Process restarted before this playbook run finished; queued to resume",
		})
		expect(handle.getPlaybookRun("done")).toMatchObject({ status: "succeeded", completedAt: null })
		expect(handle.getPlaybookRunStep("queued", "not-started")).toMatchObject({
			status: "interrupted",
			completedAt: 2000,
		})
		expect(handle.getPlaybookRunStep("running", "fetch")).toMatchObject({
			status: "interrupted",
			completedAt: 2000,
		})
		expect(handle.getPlaybookRunStep("running", "done-step")).toMatchObject({
			status: "succeeded",
			completedAt: 1120,
		})
		expect(handle.getPlaybookRunStep("orphan-running", "fetch")).toMatchObject({
			status: "interrupted",
			completedAt: 2000,
		})
		expect(handle.getPlaybookRunStep("waiting", "llm")).toMatchObject({ status: "interrupted", completedAt: 2000 })
		expect(handle.listActivePlaybookRuns()).toMatchObject([
			{ id: "queued-work", status: "queued" },
			{ id: "running", status: "queued" },
		])
	})
})

it("stores reasoning effort in run history and queue records, including disabled reasoning", () => {
	const handle = createAppDb(":memory:")
	try {
		for (const reasoningEffort of ["custom-effort", null]) {
			const queued = handle.enqueueWorkItem({
				scheduleId: "playbook:selection:manual",
				playbookId: "selection",
				runAsUserId: "user-1",
				reasoningEffort,
			})
			const run = handle.createPlaybookRun({
				id: queued.id,
				playbookId: "selection",
				mode: "manual",
				runAsUserId: "user-1",
				reasoningEffort,
			})
			expect(handle.getPlaybookRun(run.id)?.reasoningEffort).toBe(reasoningEffort)
			expect(handle.listWorkItems().find((item) => item.id === queued.id)?.reasoningEffort).toBe(reasoningEffort)
			expect(queued).not.toHaveProperty("runMode")
		}
	} finally {
		handle.db.close()
	}
})

it("opens an existing queue schema without treating retired mode labels as reasoning levels", () => {
	const handle = createAppDb(":memory:")
	try {
		handle.createPlaybookRun({
			id: "existing",
			playbookId: "selection",
			mode: "manual",
			runAsUserId: "user-1",
			inputs: { prompt: "Clara writing" },
		})
		handle.db.exec(`ALTER TABLE work_queue DROP COLUMN reasoning_effort;
		ALTER TABLE work_queue ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'balanced' CHECK(run_mode IN ('fast','balanced','deep'));
		ALTER TABLE playbook_runs DROP COLUMN reasoning_effort;`)
		initializeAppSchema(handle.db)
		expect(handle.getPlaybookRun("existing")).toMatchObject({
			inputs: { prompt: "Clara writing" },
			reasoningEffort: null,
		})
		const queued = handle.enqueueWorkItem({
			scheduleId: "playbook:selection:manual",
			playbookId: "selection",
			runAsUserId: "user-1",
			reasoningEffort: "medium",
		})
		expect(queued.reasoningEffort).toBe("medium")
		expect(queued).not.toHaveProperty("runMode")
	} finally {
		handle.db.close()
	}
})
