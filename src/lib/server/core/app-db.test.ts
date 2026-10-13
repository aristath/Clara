import { describe, it, expect } from "vitest"
import Database from "better-sqlite3"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAppDb } from "./app-db"

describe("createAppDb", () => {
	it("stores global app settings as JSON", () => {
		const handle = createAppDb(":memory:")

		handle.setAppSetting("scheduler", { maxConcurrency: 1 }, 1000)

		expect(handle.getAppSetting("scheduler")).toEqual({ maxConcurrency: 1 })
		expect(handle.getAppSetting("missing")).toBeNull()
	})

	it("adds durable task-run columns required by the current runtime to an existing app database", () => {
		const dir = mkdtempSync(join(tmpdir(), "assistant-app-db-"))
		const path = join(dir, "app.sqlite")
		try {
			const db = new Database(path)
			db.exec(`
				CREATE TABLE task_runs (
					id                    TEXT PRIMARY KEY,
					playbook_id               TEXT NOT NULL,
					mode                  TEXT NOT NULL CHECK(mode IN ('manual', 'scheduled', 'queued')),
					triggering_user_id    TEXT,
					run_as_user_id        TEXT NOT NULL,
					title                 TEXT,
					status                TEXT NOT NULL CHECK(status IN ('queued', 'running', 'waiting', 'succeeded', 'failed', 'cancelled', 'interrupted')),
					current_step_id       TEXT,
					inputs_json           TEXT NOT NULL DEFAULT '{}',
					output_artifacts_json TEXT NOT NULL DEFAULT '[]',
					error                 TEXT,
					created_at            INTEGER NOT NULL,
					started_at            INTEGER,
					completed_at          INTEGER,
					updated_at            INTEGER NOT NULL
				);
				CREATE TABLE task_run_steps (
					run_id                TEXT NOT NULL,
					step_id               TEXT NOT NULL,
					step_type             TEXT NOT NULL,
					status                TEXT NOT NULL CHECK(status IN ('pending', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'cancelled', 'interrupted')),
					input_artifacts_json  TEXT NOT NULL DEFAULT '[]',
					output_artifacts_json TEXT NOT NULL DEFAULT '[]',
					error                 TEXT,
					started_at            INTEGER,
					completed_at          INTEGER,
					updated_at            INTEGER NOT NULL,
					PRIMARY KEY(run_id, step_id)
				)
			`)
			db.close()

			const handle = createAppDb(path)
			const playbookRunColumns = handle.db.prepare(`PRAGMA table_info(playbook_runs)`).all() as { name: string }[]
			const stepColumns = handle.db.prepare(`PRAGMA table_info(playbook_run_steps)`).all() as { name: string }[]

			expect(playbookRunColumns.map((column) => column.name)).toEqual(
				expect.arrayContaining(["playbook_hash", "work_item_id"]),
			)
			expect(stepColumns.map((column) => column.name)).toEqual(
				expect.arrayContaining([
					"timeout_seconds",
					"retry_count",
					"requires_llm",
					"waited_for_idle",
					"resume_policy",
					"idempotency_key",
				]),
			)
			handle.createPlaybookRun(
				{
					id: "run-1",
					playbookId: "task",
					playbookHash: "sha256:abc",
					mode: "manual",
					runAsUserId: "user-1",
					workItemId: "work-1",
				},
				1000,
			)
			handle.upsertPlaybookRunStep(
				{
					runId: "run-1",
					stepId: "step",
					stepType: "shell",
					timeoutSeconds: 30,
					requiresLlm: false,
					resumePolicy: "idempotent",
				},
				1000,
			)
			expect(handle.getPlaybookRun("run-1")).toMatchObject({ playbookHash: "sha256:abc", workItemId: "work-1" })
			expect(handle.getPlaybookRunStep("run-1", "step")).toMatchObject({
				timeoutSeconds: 30,
				resumePolicy: "idempotent",
			})
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("detaches the legacy queue from scheduler records without losing work or history", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-queue-migration-"))
		const path = join(dir, "app.sqlite")
		try {
			const legacy = new Database(path)
			legacy.exec(`
    CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, metadata TEXT);
    INSERT INTO scheduled_tasks VALUES ('task:research:cron', 'keep history');
    CREATE TABLE IF NOT EXISTS work_queue (
	    id             TEXT PRIMARY KEY,
	    schedule_id    TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
	    playbook_id        TEXT NOT NULL,
	    run_as_user_id TEXT NOT NULL,
	    title          TEXT,
	    inputs_json    TEXT NOT NULL DEFAULT '{}',
	    dedupe_key     TEXT,
	    priority       INTEGER NOT NULL DEFAULT 0,
	    run_mode       TEXT NOT NULL DEFAULT 'balanced' CHECK(run_mode IN ('fast', 'balanced', 'deep')),
	    status         TEXT NOT NULL CHECK(status IN ('queued', 'claimed', 'running', 'done', 'error', 'cancelled')),
	    eligible_at    INTEGER NOT NULL,
	    claimed_at     INTEGER,
	    started_at     INTEGER,
	    finished_at    INTEGER,
	    error          TEXT,
	    created_at     INTEGER NOT NULL,
	    updated_at     INTEGER NOT NULL
	  );
    INSERT INTO work_queue (id, schedule_id, playbook_id, run_as_user_id, title, inputs_json,
      dedupe_key, priority, run_mode, status, eligible_at, created_at, updated_at)
    VALUES ('legacy', 'task:research:cron', 'research', 'clara', 'Historical run',
      '{"symbol":"AIR.EU"}', 'legacy-key', 4, 'deep', 'queued', 1000, 900, 1000);
   `)
			const original = legacy.prepare("SELECT * FROM work_queue").get()
			legacy.close()
			const app = createAppDb(path)
			try {
				expect(app.db.prepare("SELECT * FROM work_queue WHERE id = 'legacy'").get()).toEqual({
					...(original as object),
					schedule_id: "playbook:research:cron",
				})
				expect(app.db.prepare("SELECT * FROM scheduled_tasks").get()).toEqual({
					id: "task:research:cron",
					metadata: "keep history",
				})
				expect(app.db.pragma("foreign_key_list(work_queue)")).toEqual([])
				expect(app.claimNextWorkItem(2000)).toBeNull()
				app.enqueueWorkItem(
					{ id: "manual", scheduleId: "task:research:manual", playbookId: "research", runAsUserId: "clara" },
					2000,
				)
				expect(app.claimNextWorkItem(2000)?.id).toBe("manual")
				expect(app.db.pragma("index_list(work_queue)")).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ name: "idx_work_queue_ready" }),
						expect.objectContaining({ name: "idx_work_queue_active_dedupe" }),
					]),
				)
			} finally {
				app.db.close()
			}
			const reopened = createAppDb(path)
			expect(reopened.listWorkItems().find((item) => item.id === "legacy")?.status).toBe("queued")
			reopened.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it("creates a queue without scheduler tables and ignores old automatic work on recovery", () => {
		const app = createAppDb(":memory:")
		try {
			expect(
				app.db
					.prepare("SELECT name FROM sqlite_master WHERE name IN ('scheduled_tasks', 'scheduled_task_state')")
					.all(),
			).toEqual([])
			for (const source of ["cron", "stale", "manual", "queue"]) {
				app.enqueueWorkItem(
					{ id: source, scheduleId: `task:research:${source}`, playbookId: "research", runAsUserId: "clara" },
					1000,
				)
				app.db.prepare("UPDATE work_queue SET status = 'running' WHERE id = ?").run(source)
			}
			expect(
				app
					.recoverInterruptedWorkItems(2000)
					.map((item) => item.id)
					.sort(),
			).toEqual(["manual", "queue"])
			expect(app.listRunningWorkItems()).toEqual([])
			expect(app.claimNextWorkItem(2000)?.id).toBe("manual")
			expect(app.claimNextWorkItem(2000)?.id).toBe("queue")
			expect(app.claimNextWorkItem(2000)).toBeNull()
			expect(app.listWorkItems().find((item) => item.id === "cron")?.status).toBe("running")
			expect(app.listWorkItems().find((item) => item.id === "stale")?.status).toBe("running")
		} finally {
			app.db.close()
		}
	})

	it("renames legacy run history, steps, events and queue ownership without changing IDs or results", () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-playbook-db-")),
			path = join(dir, "app.sqlite")
		try {
			const before = createAppDb(path)
			before.createPlaybookRun(
				{
					id: "run-kept",
					playbookId: "demo",
					mode: "manual",
					runAsUserId: "clara",
					inputs: { symbol: "AAPL" },
					workItemId: "work-kept",
					playbookHash: "sha256:kept",
				},
				1000,
			)
			before.upsertPlaybookRunStep(
				{
					runId: "run-kept",
					stepId: "step-kept",
					stepType: "tool",
					status: "succeeded",
					outputArtifacts: ["completed"],
					resumePolicy: "idempotent",
				},
				1000,
			)
			before.appendPlaybookRunEvent("run-kept", "node:complete", { output: "result-kept" }, "step-kept", 1000)
			before.enqueueWorkItem(
				{ id: "work-kept", playbookId: "demo", scheduleId: "task:demo:manual", runAsUserId: "clara" },
				1000,
			)
			before.db.exec(`ALTER TABLE playbook_runs RENAME TO task_runs;
    ALTER TABLE task_runs RENAME COLUMN playbook_id TO task_id;
    ALTER TABLE task_runs RENAME COLUMN playbook_hash TO task_hash;
    ALTER TABLE playbook_run_steps RENAME TO task_run_steps;
    ALTER TABLE playbook_run_events RENAME TO task_run_events;
    ALTER TABLE work_queue RENAME COLUMN playbook_id TO task_id;`)
			before.db.close()
			const after = createAppDb(path)
			expect(after.getPlaybookRun("run-kept")).toMatchObject({
				id: "run-kept",
				playbookId: "demo",
				playbookHash: "sha256:kept",
				inputs: { symbol: "AAPL" },
				workItemId: "work-kept",
			})
			expect(after.getPlaybookRunStep("run-kept", "step-kept")).toMatchObject({
				status: "succeeded",
				outputArtifacts: ["completed"],
				resumePolicy: "idempotent",
			})
			expect(after.listPlaybookRunEvents("run-kept")).toMatchObject([{ payload: { output: "result-kept" } }])
			expect(after.listWorkItems()).toMatchObject([
				{ id: "work-kept", playbookId: "demo", scheduleId: "playbook:demo:manual" },
			])
			expect(
				after.db
					.prepare(
						"SELECT name FROM sqlite_master WHERE name IN ('task_runs','task_run_steps','task_run_events')",
					)
					.all(),
			).toEqual([])
			expect(after.db.pragma("foreign_key_check")).toEqual([])
			after.db.close()
			const again = createAppDb(path)
			expect(again.getPlaybookRun("run-kept")?.id).toBe("run-kept")
			again.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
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
				runMode: "deep",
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
			runMode: "deep",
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
				scheduleId: "task:task:manual",
				playbookId: "task",
				runAsUserId: "user-1",
			},
			1000,
		)
		handle.enqueueWorkItem(
			{
				id: "running-work",
				scheduleId: "task:task:manual",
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
