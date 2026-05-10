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

	it('creates the working-memory schedule table', () => {
		const handle = createAppDb(':memory:')

		const workingColumns = handle.db.prepare(`PRAGMA table_info(working_memories)`).all() as Array<{ name: string; type: string }>

		expect(workingColumns.map((column) => [column.name, column.type])).toEqual([
			['memory_id', 'TEXT'],
			['user_id', 'TEXT'],
			['status', 'TEXT'],
			['event_at', 'INTEGER'],
			['notified_at', 'INTEGER'],
			['created_at', 'INTEGER'],
			['updated_at', 'INTEGER'],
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

	it('migrates old working memories without inventing event times', () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-app-db-'))
		const path = join(dir, 'app.sqlite')
		try {
			const db = new Database(path)
			db.exec(`
				CREATE TABLE working_memories (
					memory_id    TEXT PRIMARY KEY,
					user_id      TEXT NOT NULL,
					status       TEXT NOT NULL CHECK(status IN ('active', 'expired', 'resolved')),
					event_at     INTEGER,
					active_until INTEGER NOT NULL,
					created_at   INTEGER NOT NULL,
					updated_at   INTEGER NOT NULL
				);
				INSERT INTO working_memories (memory_id, user_id, status, event_at, active_until, created_at, updated_at)
				VALUES
					('old-event', 'user-1', 'active', 1500, 2000, 1000, 1000),
					('old-expired', 'user-1', 'expired', 900, 2000, 1000, 1000),
					('old-no-event', 'user-1', 'active', NULL, 2000, 1000, 1000)
			`)
			db.close()

			const handle = createAppDb(path)
			const columns = handle.db.prepare(`PRAGMA table_info(working_memories)`).all() as Array<{ name: string; type: string }>
			expect(columns.map((column) => [column.name, column.type])).toEqual([
				['memory_id', 'TEXT'],
				['user_id', 'TEXT'],
				['status', 'TEXT'],
				['event_at', 'INTEGER'],
				['notified_at', 'INTEGER'],
				['created_at', 'INTEGER'],
				['updated_at', 'INTEGER'],
			])
			expect(handle.getWorkingMemory('old-event')).toMatchObject({
				memoryId: 'old-event',
				userId: 'user-1',
				status: 'active',
				eventAt: 1500,
				notifiedAt: null,
			})
			expect(handle.getWorkingMemory('old-expired')).toMatchObject({ status: 'resolved' })
			expect(handle.getWorkingMemory('old-no-event')).toBeNull()
			expect(handle.listDueWorkingMemories(2500)).toMatchObject([
				{ memoryId: 'old-event', eventAt: 1500, notifiedAt: null },
			])
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('adds durable task-run columns required by the current runtime to an existing app database', () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-app-db-'))
		const path = join(dir, 'app.sqlite')
		try {
			const db = new Database(path)
			db.exec(`
				CREATE TABLE proactive_actions (
					id           TEXT PRIMARY KEY,
					user_id      TEXT NOT NULL,
					kind         TEXT NOT NULL,
					due_at       INTEGER NOT NULL,
					status       TEXT NOT NULL,
					payload_json TEXT NOT NULL DEFAULT '{}',
					attempts     INTEGER NOT NULL DEFAULT 0,
					created_at   INTEGER NOT NULL,
					updated_at   INTEGER NOT NULL
				);
				CREATE TABLE task_runs (
					id                    TEXT PRIMARY KEY,
					task_id               TEXT NOT NULL,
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
			const taskRunColumns = handle.db.prepare(`PRAGMA table_info(task_runs)`).all() as Array<{ name: string }>
			const stepColumns = handle.db.prepare(`PRAGMA table_info(task_run_steps)`).all() as Array<{ name: string }>
			const retiredTable = handle.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'proactive_actions'`).get()

			expect(taskRunColumns.map((column) => column.name)).toEqual(expect.arrayContaining(['task_hash', 'work_item_id']))
			expect(stepColumns.map((column) => column.name)).toEqual(expect.arrayContaining([
				'timeout_seconds',
				'retry_count',
				'requires_llm',
				'waited_for_idle',
				'resume_policy',
				'idempotency_key',
			]))
			expect(retiredTable).toBeUndefined()
			handle.createTaskRun({
				id: 'run-1',
				taskId: 'task',
				taskHash: 'sha256:abc',
				mode: 'manual',
				runAsUserId: 'user-1',
				workItemId: 'work-1',
			}, 1000)
			handle.upsertTaskRunStep({
				runId: 'run-1',
				stepId: 'step',
				stepType: 'shell',
				timeoutSeconds: 30,
				requiresLlm: false,
				resumePolicy: 'idempotent',
			}, 1000)
			expect(handle.getTaskRun('run-1')).toMatchObject({ taskHash: 'sha256:abc', workItemId: 'work-1' })
			expect(handle.getTaskRunStep('run-1', 'step')).toMatchObject({ timeoutSeconds: 30, resumePolicy: 'idempotent' })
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

	it('stores active working memories and finds due ones', () => {
		const handle = createAppDb(':memory:')

		handle.upsertWorkingMemory({
			memoryId: 'mem-1',
			userId: 'user-1',
			eventAt: 2000,
		}, 1000)
		handle.upsertWorkingMemory({
			memoryId: 'mem-2',
			userId: 'user-1',
			eventAt: 900,
		}, 1000)
		handle.upsertWorkingMemory({
			memoryId: 'mem-other-user',
			userId: 'user-2',
			eventAt: 3000,
		}, 1000)

		expect(handle.listActiveWorkingMemories('user-1')).toMatchObject([
			{ memoryId: 'mem-2', status: 'active', eventAt: 900, notifiedAt: null },
			{ memoryId: 'mem-1', status: 'active', eventAt: 2000, notifiedAt: null },
		])
		expect(handle.listDueWorkingMemories(1500)).toMatchObject([
			{ memoryId: 'mem-2', status: 'active', eventAt: 900, notifiedAt: null },
		])
		expect(handle.markWorkingMemoryNotified('mem-2', 1600)).toMatchObject({
			memoryId: 'mem-2',
			status: 'active',
			notifiedAt: 1600,
			updatedAt: 1600,
		})
		expect(handle.listDueWorkingMemories(1700)).toEqual([])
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
