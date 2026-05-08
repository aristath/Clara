import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDb } from './app-db'

describe('createAppDb', () => {
	it('stores global app settings as JSON', () => {
		const handle = createAppDb(':memory:')

		handle.setAppSetting('scheduler', { maxConcurrency: 1 }, 1000)

		expect(handle.getAppSetting('scheduler')).toEqual({ maxConcurrency: 1 })
		expect(handle.getAppSetting('missing')).toBeNull()
	})

	it('does not create retired definition tables', () => {
		const handle = createAppDb(':memory:')

		const tables = handle.db.prepare(`
			SELECT name FROM sqlite_master
			WHERE type = 'table' AND name = 'task_definitions'
			ORDER BY name
		`).all()

		expect(tables).toEqual([])
		expect('upsertTaskDefinition' in handle).toBe(false)
	})

	it('creates the global URL cache table', () => {
		const handle = createAppDb(':memory:')

		const columns = handle.db.prepare(`PRAGMA table_info(url_cache)`).all() as Array<{ name: string; type: string }>

		expect(columns.map((column) => [column.name, column.type])).toEqual([
			['url', 'TEXT'],
			['summary', 'TEXT'],
			['content', 'TEXT'],
			['created_at', 'INTEGER'],
			['last_accessed', 'INTEGER'],
			['in_flight', 'INTEGER'],
		])
	})

	it('adds the URL cache in-flight column to an existing app database', () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-app-db-'))
		const path = join(dir, 'app.sqlite')
		try {
			const db = new Database(path)
			db.exec(`
				CREATE TABLE url_cache (
					url           TEXT PRIMARY KEY,
					summary       TEXT NOT NULL DEFAULT '',
					content       TEXT NOT NULL DEFAULT '',
					created_at    INTEGER NOT NULL,
					last_accessed INTEGER NOT NULL
				)
			`)
			db.close()

			const handle = createAppDb(path)
			const columns = handle.db.prepare(`PRAGMA table_info(url_cache)`).all() as Array<{ name: string; type: string }>

			expect(columns.map((column) => [column.name, column.type])).toContainEqual(['in_flight', 'INTEGER'])
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('migrates the intermediate pipeline scheduler schema to task scheduling', () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-app-db-'))
		const path = join(dir, 'app.sqlite')
		try {
			const db = new Database(path)
			db.exec(`
				CREATE TABLE scheduled_tasks (
					id             TEXT PRIMARY KEY,
					pipeline_id    TEXT NOT NULL,
					run_as_user_id TEXT NOT NULL,
					trigger_json   TEXT NOT NULL,
					policy_json    TEXT NOT NULL,
					enabled        INTEGER NOT NULL DEFAULT 1,
					created_at     INTEGER NOT NULL,
					updated_at     INTEGER NOT NULL
				);
				CREATE TABLE scheduled_task_state (
					task_id              TEXT PRIMARY KEY,
					status               TEXT NOT NULL,
					last_started_at      INTEGER,
					last_finished_at     INTEGER,
					last_success_at      INTEGER,
					next_eligible_at     INTEGER,
					consecutive_failures INTEGER NOT NULL DEFAULT 0,
					last_error           TEXT,
					updated_at           INTEGER NOT NULL
				);
				CREATE TABLE work_queue (
					id             TEXT PRIMARY KEY,
					task_id        TEXT NOT NULL,
					pipeline_id    TEXT NOT NULL,
					run_as_user_id TEXT NOT NULL,
					priority       INTEGER NOT NULL DEFAULT 0,
					status         TEXT NOT NULL,
					eligible_at    INTEGER NOT NULL,
					claimed_at     INTEGER,
					started_at     INTEGER,
					finished_at    INTEGER,
					error          TEXT,
					created_at     INTEGER NOT NULL,
					updated_at     INTEGER NOT NULL,
					title          TEXT,
					inputs_json    TEXT NOT NULL DEFAULT '{}',
					dedupe_key     TEXT,
					run_mode       TEXT NOT NULL DEFAULT 'balanced'
				);
				INSERT INTO scheduled_tasks (
					id, pipeline_id, run_as_user_id, trigger_json, policy_json, enabled, created_at, updated_at
				) VALUES (
					'pipeline:daily:cron', 'daily', 'user-1', '{"type":"cron","cron":"0 9 * * *"}', '{"runWhen":"idle"}', 1, 1000, 1000
				);
				INSERT INTO scheduled_task_state (task_id, status, updated_at)
				VALUES ('pipeline:daily:cron', 'idle', 1000);
				INSERT INTO work_queue (
					id, task_id, pipeline_id, run_as_user_id, priority, status, eligible_at,
					created_at, updated_at, title, inputs_json, dedupe_key, run_mode
				) VALUES (
					'work-1', 'pipeline:daily:cron', 'daily', 'user-1', 5, 'done', 1000,
					1000, 1100, 'Daily', '{"symbol":"EXAMPLE.US"}', 'daily:EXAMPLE.US', 'deep'
				);
			`)
			db.close()

			const handle = createAppDb(path)
			const scheduledColumns = handle.db.prepare(`PRAGMA table_info(scheduled_tasks)`).all() as Array<{ name: string }>
			const stateColumns = handle.db.prepare(`PRAGMA table_info(scheduled_task_state)`).all() as Array<{ name: string }>
			const queueColumns = handle.db.prepare(`PRAGMA table_info(work_queue)`).all() as Array<{ name: string }>

			expect(scheduledColumns.map((column) => column.name)).toContain('task_id')
			expect(scheduledColumns.map((column) => column.name)).not.toContain('pipeline_id')
			expect(stateColumns.map((column) => column.name)).toContain('schedule_id')
			expect(stateColumns.map((column) => column.name)).not.toContain('task_id')
			expect(queueColumns.map((column) => column.name)).toContain('schedule_id')
			expect(queueColumns.map((column) => column.name)).not.toContain('pipeline_id')
			expect(handle.getScheduledTask('pipeline:daily:cron')).toMatchObject({
				id: 'pipeline:daily:cron',
				taskId: 'daily',
				enabled: false,
			})
			expect(handle.getScheduledTaskState('pipeline:daily:cron')).toMatchObject({
				scheduleId: 'pipeline:daily:cron',
				status: 'disabled',
			})
			expect(handle.listWorkItems().find((item) => item.id === 'work-1')).toMatchObject({
				id: 'work-1',
				scheduleId: 'pipeline:daily:cron',
				taskId: 'daily',
				inputs: { symbol: 'EXAMPLE.US' },
				runMode: 'deep',
			})
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('upserts scheduled tasks and creates scheduler state', () => {
		const handle = createAppDb(':memory:')

		handle.upsertScheduledTask({
			id: 'daily-universe',
			taskId: 'fetch-universe',
			runAsUserId: 'user-1',
			trigger: { type: 'cron', cron: '0 9 * * *' },
			policy: { runWhen: 'idle', timeoutSeconds: 900 },
		}, 1000)

		expect(handle.getScheduledTask('daily-universe')).toMatchObject({
			id: 'daily-universe',
			taskId: 'fetch-universe',
			runAsUserId: 'user-1',
			trigger: { type: 'cron', cron: '0 9 * * *' },
			policy: { runWhen: 'idle', timeoutSeconds: 900 },
			enabled: true,
			createdAt: 1000,
			updatedAt: 1000,
		})
		expect(handle.getScheduledTaskState('daily-universe')).toMatchObject({
			scheduleId: 'daily-universe',
			status: 'idle',
			consecutiveFailures: 0,
			updatedAt: 1000,
		})

		handle.upsertScheduledTask({
			id: 'daily-universe',
			taskId: 'fetch-universe-v2',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 43200 },
			policy: { runWhen: 'idle' },
			enabled: false,
		}, 2000)

		expect(handle.getScheduledTask('daily-universe')).toMatchObject({
			taskId: 'fetch-universe-v2',
			trigger: { type: 'stale_after', seconds: 43200 },
			enabled: false,
			createdAt: 1000,
			updatedAt: 2000,
		})
		expect(handle.getScheduledTaskState('daily-universe')).toMatchObject({
			status: 'disabled',
			updatedAt: 2000,
		})

		handle.setScheduledTaskEnabled('daily-universe', true, 3000)
		expect(handle.getScheduledTaskState('daily-universe')).toMatchObject({
			status: 'idle',
			updatedAt: 3000,
		})
	})

	it('updates scheduled task state with explicit null values', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'articles',
			taskId: 'fetch-articles',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 43200 },
			policy: { runWhen: 'idle' },
		}, 1000)

		handle.updateScheduledTaskState('articles', {
			status: 'backoff',
			nextEligibleAt: 5000,
			consecutiveFailures: 2,
			lastError: 'rate limited',
		}, 2000)
		expect(handle.getScheduledTaskState('articles')).toMatchObject({
			status: 'backoff',
			nextEligibleAt: 5000,
			consecutiveFailures: 2,
			lastError: 'rate limited',
			updatedAt: 2000,
		})

		handle.updateScheduledTaskState('articles', { nextEligibleAt: null, lastError: null }, 3000)
		expect(handle.getScheduledTaskState('articles')).toMatchObject({
			status: 'backoff',
			nextEligibleAt: null,
			consecutiveFailures: 2,
			lastError: null,
			updatedAt: 3000,
		})
	})

	it('claims only eligible queued work, preferring higher priority then older rows', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			taskId: 'research-task',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)

		handle.enqueueWorkItem({
			id: 'future',
			scheduleId: 'task',
			taskId: 'research-task',
			runAsUserId: 'user-1',
			title: 'Future work',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'research-task:EXAMPLE.US',
			priority: 100,
			runMode: 'deep',
			eligibleAt: 9000,
		}, 1000)
		handle.enqueueWorkItem({ id: 'old-low', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1', priority: 1 }, 1100)
		handle.enqueueWorkItem({ id: 'new-high', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1', priority: 5 }, 1200)

		expect(handle.getActiveWorkItemForSchedule('task')).toMatchObject({
			id: 'future',
			title: 'Future work',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'research-task:EXAMPLE.US',
			runMode: 'deep',
		})
		expect(handle.getActiveWorkItemForTask('research-task')).toMatchObject({
			id: 'future',
			title: 'Future work',
		})
		expect(handle.getActiveWorkItemByDedupeKey('research-task:EXAMPLE.US')).toMatchObject({ id: 'future' })
		expect(handle.claimNextWorkItem(2000)).toMatchObject({
			id: 'new-high',
			status: 'claimed',
			claimedAt: 2000,
		})
		expect(handle.claimNextWorkItem(2001)).toMatchObject({
			id: 'old-low',
			status: 'claimed',
			claimedAt: 2001,
		})
		expect(handle.claimNextWorkItem(2002)).toBeNull()
	})

	it('deduplicates active work items by dedupe key', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			taskId: 'research-task',
			runAsUserId: 'user-1',
			trigger: { type: 'queued_task' },
			policy: { runWhen: 'idle' },
		}, 1000)

		const first = handle.enqueueWorkItem({ id: 'first', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1', dedupeKey: 'research-task:one' }, 1000)
		const duplicate = handle.enqueueWorkItem({ id: 'second', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1', dedupeKey: 'research-task:one' }, 1001)
		expect(duplicate.id).toBe(first.id)
		expect(handle.listWorkItems()).toHaveLength(1)

		handle.claimNextWorkItem(1100)
		handle.finishWorkItem('first', 'done', null, 1200)
		const next = handle.enqueueWorkItem({ id: 'second', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1', dedupeKey: 'research-task:one' }, 1300)
		expect(next.id).toBe('second')
		expect(handle.listWorkItems()).toHaveLength(2)
	})

	it('marks claimed work running and then finished', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			taskId: 'research-task',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)
		handle.enqueueWorkItem({ id: 'work', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1' }, 1000)
		handle.claimNextWorkItem(1100)

		expect(handle.markWorkItemRunning('work', 1200)).toMatchObject({
			id: 'work',
			status: 'running',
			startedAt: 1200,
		})
		expect(handle.finishWorkItem('work', 'error', 'timed out', 1300)).toMatchObject({
			id: 'work',
			status: 'error',
			finishedAt: 1300,
			error: 'timed out',
		})
		expect(handle.markWorkItemRunning('work', 1400)).toBeNull()
		expect(handle.finishWorkItem('work', 'done', null, 1500)).toBeNull()
	})

	it('requeues claimed and running work left behind by a restart', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			taskId: 'research-task',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)
		handle.enqueueWorkItem({ id: 'claimed', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1' }, 1000)
		handle.enqueueWorkItem({ id: 'queued', scheduleId: 'task', taskId: 'research-task', runAsUserId: 'user-1' }, 1001)
		handle.claimNextWorkItem(1100)

		expect(handle.listRunningWorkItems()).toMatchObject([
			{ id: 'claimed', status: 'claimed' },
		])
		expect(handle.recoverInterruptedWorkItems(2000)).toEqual([{ id: 'claimed', scheduleId: 'task' }])
		expect(handle.listWorkItems()).toMatchObject([
			{
				id: 'claimed',
				status: 'queued',
				claimedAt: null,
				startedAt: null,
				finishedAt: null,
				error: 'Process restarted before this task work finished; queued to resume',
			},
			{ id: 'queued', status: 'queued', finishedAt: null },
		])
	})

	it('stores durable task runs in app-level state', () => {
		const handle = createAppDb(':memory:')

		const run = handle.createTaskRun({
			id: 'run-1',
			taskId: 'daily-research',
			taskHash: 'sha256:abc',
			mode: 'manual',
			triggeringUserId: 'user-1',
			runAsUserId: 'user-1',
			title: 'Daily research',
			inputs: { symbol: 'EXAMPLE.US' },
		}, 1000)

		expect(run).toMatchObject({
			id: 'run-1',
			taskId: 'daily-research',
			taskHash: 'sha256:abc',
			mode: 'manual',
			triggeringUserId: 'user-1',
			runAsUserId: 'user-1',
			title: 'Daily research',
			status: 'queued',
			inputs: { symbol: 'EXAMPLE.US' },
			outputArtifacts: [],
			createdAt: 1000,
			updatedAt: 1000,
		})

		expect(handle.updateTaskRun('run-1', {
			status: 'running',
			currentStepId: 'fetch',
			startedAt: 1100,
		}, 1100)).toMatchObject({
			status: 'running',
			currentStepId: 'fetch',
			startedAt: 1100,
			updatedAt: 1100,
		})

		expect(handle.updateTaskRun('run-1', {
			status: 'succeeded',
			currentStepId: null,
			completedAt: 2000,
			outputArtifacts: [{ path: 'tasks/daily-research/result.json' }],
		}, 2000)).toMatchObject({
			status: 'succeeded',
			currentStepId: null,
			completedAt: 2000,
			outputArtifacts: [{ path: 'tasks/daily-research/result.json' }],
		})

		expect(handle.listTaskRuns()).toMatchObject([{ id: 'run-1', status: 'succeeded' }])
	})

	it('stores durable task run steps with resume and idempotency metadata', () => {
		const handle = createAppDb(':memory:')
		handle.createTaskRun({
			id: 'run-1',
			taskId: 'daily-research',
			mode: 'scheduled',
			runAsUserId: 'user-1',
		}, 1000)

		expect(handle.upsertTaskRunStep({
			runId: 'run-1',
			stepId: 'store-memory',
			stepType: 'prompt',
			status: 'running',
			inputArtifacts: [{ path: 'article.md' }],
			timeoutSeconds: 360,
			retryCount: 1,
			requiresLlm: true,
			waitedForIdle: true,
			resumePolicy: 'idempotent',
			idempotencyKey: 'memory:abc',
			startedAt: 1100,
		}, 1100)).toMatchObject({
			runId: 'run-1',
			stepId: 'store-memory',
			stepType: 'prompt',
			status: 'running',
			inputArtifacts: [{ path: 'article.md' }],
			timeoutSeconds: 360,
			retryCount: 1,
			requiresLlm: true,
			waitedForIdle: true,
			resumePolicy: 'idempotent',
			idempotencyKey: 'memory:abc',
			startedAt: 1100,
		})

		handle.upsertTaskRunStep({
			runId: 'run-1',
			stepId: 'store-memory',
			stepType: 'prompt',
			status: 'succeeded',
			outputArtifacts: [{ memoryId: 'mem-1' }],
			timeoutSeconds: 360,
			retryCount: 1,
			requiresLlm: true,
			waitedForIdle: true,
			resumePolicy: 'idempotent',
			idempotencyKey: 'memory:abc',
			completedAt: 1300,
		}, 1300)

		expect(handle.getTaskRunStep('run-1', 'store-memory')).toMatchObject({
			status: 'succeeded',
			outputArtifacts: [{ memoryId: 'mem-1' }],
			completedAt: 1300,
		})
		expect(handle.listTaskRunSteps('run-1')).toMatchObject([{ stepId: 'store-memory' }])
	})

	it('preserves durable task run step metadata across partial updates', () => {
		const handle = createAppDb(':memory:')
		handle.createTaskRun({
			id: 'run-1',
			taskId: 'daily-research',
			mode: 'scheduled',
			runAsUserId: 'user-1',
		}, 1000)

		handle.upsertTaskRunStep({
			runId: 'run-1',
			stepId: 'fetch',
			stepType: 'shell',
			status: 'running',
			timeoutSeconds: 300,
			requiresLlm: false,
			waitedForIdle: false,
			startedAt: 1100,
		}, 1100)

		handle.upsertTaskRunStep({
			runId: 'run-1',
			stepId: 'fetch',
			stepType: 'shell',
			status: 'succeeded',
			completedAt: 1200,
		}, 1200)

		expect(handle.getTaskRunStep('run-1', 'fetch')).toMatchObject({
			stepType: 'shell',
			status: 'succeeded',
			timeoutSeconds: 300,
			requiresLlm: false,
			waitedForIdle: false,
			startedAt: 1100,
			completedAt: 1200,
		})
	})

	it('stores durable task run events and removes them with the run', () => {
		const handle = createAppDb(':memory:')
		handle.createTaskRun({
			id: 'run-1',
			taskId: 'daily-research',
			mode: 'manual',
			runAsUserId: 'user-1',
		}, 1000)

		handle.appendTaskRunEvent('run-1', 'run_start', { taskId: 'daily-research' }, null, 1000)
		handle.appendTaskRunEvent('run-1', 'step_end', { output: 'ok' }, 'fetch', 1100)

		expect(handle.listTaskRunEvents('run-1')).toEqual([
			expect.objectContaining({ runId: 'run-1', stepId: null, eventType: 'run_start', payload: { taskId: 'daily-research' }, createdAt: 1000 }),
			expect.objectContaining({ runId: 'run-1', stepId: 'fetch', eventType: 'step_end', payload: { output: 'ok' }, createdAt: 1100 }),
		])

		handle.db.prepare(`DELETE FROM task_runs WHERE id = ?`).run('run-1')
		expect(handle.listTaskRunEvents('run-1')).toEqual([])
	})

	it('recovers unfinished task runs and their unfinished steps left behind by a restart', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task:task:manual',
			taskId: 'task',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'immediate' },
		}, 999)
		handle.enqueueWorkItem({
			id: 'queued-work',
			scheduleId: 'task:task:manual',
			taskId: 'task',
			runAsUserId: 'user-1',
		}, 1000)
		handle.enqueueWorkItem({
			id: 'running-work',
			scheduleId: 'task:task:manual',
			taskId: 'task',
			runAsUserId: 'user-1',
		}, 1001)
		handle.createTaskRun({ id: 'queued', taskId: 'task', mode: 'manual', runAsUserId: 'user-1' }, 1000)
		handle.createTaskRun({ id: 'queued-work', taskId: 'task', mode: 'manual', runAsUserId: 'user-1', workItemId: 'queued-work' }, 1000)
		handle.createTaskRun({ id: 'running', taskId: 'task', mode: 'manual', runAsUserId: 'user-1', status: 'running', workItemId: 'running-work' }, 1001)
		handle.createTaskRun({ id: 'orphan-running', taskId: 'task', mode: 'manual', runAsUserId: 'user-1', status: 'running' }, 1001)
		handle.createTaskRun({ id: 'waiting', taskId: 'task', mode: 'manual', runAsUserId: 'user-1', status: 'waiting' }, 1002)
		handle.createTaskRun({ id: 'done', taskId: 'task', mode: 'manual', runAsUserId: 'user-1', status: 'succeeded' }, 1003)
		handle.upsertTaskRunStep({
			runId: 'queued',
			stepId: 'not-started',
			stepType: 'shell',
			status: 'pending',
		}, 1004)
		handle.upsertTaskRunStep({
			runId: 'running',
			stepId: 'fetch',
			stepType: 'shell',
			status: 'running',
			startedAt: 1100,
		}, 1100)
		handle.upsertTaskRunStep({
			runId: 'orphan-running',
			stepId: 'fetch',
			stepType: 'shell',
			status: 'running',
			startedAt: 1100,
		}, 1100)
		handle.upsertTaskRunStep({
			runId: 'running',
			stepId: 'done-step',
			stepType: 'shell',
			status: 'succeeded',
			startedAt: 1110,
			completedAt: 1120,
		}, 1120)
		handle.upsertTaskRunStep({
			runId: 'waiting',
			stepId: 'llm',
			stepType: 'prompt',
			status: 'waiting',
			startedAt: 1200,
			requiresLlm: true,
			waitedForIdle: true,
		}, 1200)

		const recoveredRuns = handle.recoverInterruptedTaskRuns(2000)
		expect(recoveredRuns).toHaveLength(4)
		expect(recoveredRuns).toEqual(expect.arrayContaining([
			expect.objectContaining({ id: 'running', status: 'queued', completedAt: null }),
			expect.objectContaining({ id: 'queued', status: 'interrupted', completedAt: 2000 }),
			expect.objectContaining({ id: 'orphan-running', status: 'interrupted', completedAt: 2000 }),
			expect.objectContaining({ id: 'waiting', status: 'interrupted', completedAt: 2000 }),
		]))
		expect(handle.getTaskRun('queued-work')).toMatchObject({ status: 'queued', completedAt: null })
		expect(handle.getTaskRun('running')).toMatchObject({
			status: 'queued',
			currentStepId: null,
			completedAt: null,
			error: 'Process restarted before this task run finished; queued to resume',
		})
		expect(handle.getTaskRun('done')).toMatchObject({ status: 'succeeded', completedAt: null })
		expect(handle.getTaskRunStep('queued', 'not-started')).toMatchObject({ status: 'interrupted', completedAt: 2000 })
		expect(handle.getTaskRunStep('running', 'fetch')).toMatchObject({ status: 'interrupted', completedAt: 2000 })
		expect(handle.getTaskRunStep('running', 'done-step')).toMatchObject({ status: 'succeeded', completedAt: 1120 })
		expect(handle.getTaskRunStep('orphan-running', 'fetch')).toMatchObject({ status: 'interrupted', completedAt: 2000 })
		expect(handle.getTaskRunStep('waiting', 'llm')).toMatchObject({ status: 'interrupted', completedAt: 2000 })
		expect(handle.listActiveTaskRuns()).toMatchObject([
			{ id: 'queued-work', status: 'queued' },
			{ id: 'running', status: 'queued' },
		])
	})
})
