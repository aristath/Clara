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

	it('stores task and pipeline definitions', () => {
		const handle = createAppDb(':memory:')

		handle.upsertTaskDefinition({
			id: 'research-query',
			name: 'Research query',
			type: 'prompt',
			timeout: 360,
			config: { prompt: 'Pick useful results.', outputType: 'json' },
		}, 1000)
		handle.upsertPipelineDefinition({
			id: 'securities-research',
			name: 'Securities research',
			enabled: false,
			schedule: null,
			steps: [
				{ id: 'example-us', task: 'research-query', inputs: { symbol: 'EXAMPLE.US' } },
			],
		}, 1000)

		expect(handle.getTaskDefinition('research-query')).toMatchObject({
			id: 'research-query',
			type: 'prompt',
			timeout: 360,
		})
		expect(handle.listTaskDefinitions()).toHaveLength(1)
		expect(handle.getPipelineDefinition('securities-research')).toMatchObject({
			id: 'securities-research',
			steps: [{ id: 'example-us', task: 'research-query', inputs: { symbol: 'EXAMPLE.US' } }],
		})
		expect(handle.listPipelineDefinitions()).toHaveLength(1)

		expect(handle.deleteTaskDefinition('research-query')).toBe(true)
		expect(handle.deletePipelineDefinition('securities-research')).toBe(true)
		expect(handle.getTaskDefinition('research-query')).toBeNull()
		expect(handle.getPipelineDefinition('securities-research')).toBeNull()
	})

	it('upserts scheduled tasks and creates scheduler state', () => {
		const handle = createAppDb(':memory:')

		handle.upsertScheduledTask({
			id: 'daily-universe',
			pipelineId: 'fetch-universe',
			runAsUserId: 'user-1',
			trigger: { type: 'cron', cron: '0 9 * * *' },
			policy: { runWhen: 'idle', timeoutSeconds: 900 },
		}, 1000)

		expect(handle.getScheduledTask('daily-universe')).toMatchObject({
			id: 'daily-universe',
			pipelineId: 'fetch-universe',
			runAsUserId: 'user-1',
			trigger: { type: 'cron', cron: '0 9 * * *' },
			policy: { runWhen: 'idle', timeoutSeconds: 900 },
			enabled: true,
			createdAt: 1000,
			updatedAt: 1000,
		})
		expect(handle.getScheduledTaskState('daily-universe')).toMatchObject({
			taskId: 'daily-universe',
			status: 'idle',
			consecutiveFailures: 0,
			updatedAt: 1000,
		})

		handle.upsertScheduledTask({
			id: 'daily-universe',
			pipelineId: 'fetch-universe-v2',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 43200 },
			policy: { runWhen: 'idle' },
			enabled: false,
		}, 2000)

		expect(handle.getScheduledTask('daily-universe')).toMatchObject({
			pipelineId: 'fetch-universe-v2',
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

	it('removes legacy workflow scheduler rows when opening the app database', () => {
		const dir = mkdtempSync(join(tmpdir(), 'assistant-app-db-'))
		const dbPath = join(dir, 'app.sqlite')

		try {
			const seed = new Database(dbPath)
			seed.exec(`
			  CREATE TABLE scheduled_tasks (
			    id             TEXT PRIMARY KEY,
			    pipeline_id    TEXT NOT NULL,
			    run_as_user_id TEXT NOT NULL,
			    trigger_json   TEXT NOT NULL,
			    policy_json    TEXT NOT NULL,
			    enabled        INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
			    created_at     INTEGER NOT NULL,
			    updated_at     INTEGER NOT NULL
			  );
			  CREATE TABLE scheduled_task_state (
			    task_id              TEXT PRIMARY KEY REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
			    status               TEXT NOT NULL CHECK(status IN ('idle', 'queued', 'running', 'backoff', 'disabled')),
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
			    task_id        TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
			    pipeline_id    TEXT NOT NULL,
			    run_as_user_id TEXT NOT NULL,
			    title          TEXT,
			    inputs_json    TEXT NOT NULL DEFAULT '{}',
			    dedupe_key     TEXT,
			    priority       INTEGER NOT NULL DEFAULT 0,
			    status         TEXT NOT NULL CHECK(status IN ('queued', 'claimed', 'running', 'done', 'error', 'cancelled')),
			    eligible_at    INTEGER NOT NULL,
			    claimed_at     INTEGER,
			    started_at     INTEGER,
			    finished_at    INTEGER,
			    error          TEXT,
			    created_at     INTEGER NOT NULL,
			    updated_at     INTEGER NOT NULL
			  );
			  INSERT INTO scheduled_tasks VALUES
			    ('workflow:legacy:queue', 'legacy', 'user-1', '{"type":"queued_pipeline"}', '{"runWhen":"idle"}', 1, 1000, 1000),
			    ('pipeline:keep:queue', 'keep', 'user-1', '{"type":"queued_pipeline"}', '{"runWhen":"idle"}', 1, 1000, 1000);
			  INSERT INTO scheduled_task_state (task_id, status, updated_at) VALUES
			    ('workflow:legacy:queue', 'idle', 1000),
			    ('pipeline:keep:queue', 'idle', 1000);
			  INSERT INTO work_queue (id, task_id, pipeline_id, run_as_user_id, inputs_json, priority, status, eligible_at, created_at, updated_at) VALUES
			    ('legacy-work', 'workflow:legacy:queue', 'legacy', 'user-1', '{}', 0, 'queued', 1000, 1000, 1000),
			    ('keep-work', 'pipeline:keep:queue', 'keep', 'user-1', '{}', 0, 'queued', 1000, 1000, 1000);
			`)
			seed.close()

			const handle = createAppDb(dbPath)
			expect(handle.getScheduledTask('workflow:legacy:queue')).toBeNull()
			expect(handle.getScheduledTaskState('workflow:legacy:queue')).toBeNull()
			expect(handle.listWorkItems().map((item) => item.id)).toEqual(['keep-work'])
			expect(handle.getScheduledTask('pipeline:keep:queue')).toMatchObject({ id: 'pipeline:keep:queue' })
			handle.db.close()
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	it('updates scheduled task state with explicit null values', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'articles',
			pipelineId: 'fetch-articles',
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
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)

		handle.enqueueWorkItem({
			id: 'future',
			taskId: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			title: 'Future work',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'wf:EXAMPLE.US',
			priority: 100,
			eligibleAt: 9000,
		}, 1000)
		handle.enqueueWorkItem({ id: 'old-low', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', priority: 1 }, 1100)
		handle.enqueueWorkItem({ id: 'new-high', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', priority: 5 }, 1200)

		expect(handle.getActiveWorkItemForTask('task')).toMatchObject({
			id: 'future',
			title: 'Future work',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'wf:EXAMPLE.US',
		})
		expect(handle.getActiveWorkItemByDedupeKey('wf:EXAMPLE.US')).toMatchObject({ id: 'future' })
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
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'queued_pipeline' },
			policy: { runWhen: 'idle' },
		}, 1000)

		const first = handle.enqueueWorkItem({ id: 'first', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', dedupeKey: 'wf:one' }, 1000)
		const duplicate = handle.enqueueWorkItem({ id: 'second', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', dedupeKey: 'wf:one' }, 1001)
		expect(duplicate.id).toBe(first.id)
		expect(handle.listWorkItems()).toHaveLength(1)

		handle.claimNextWorkItem(1100)
		handle.finishWorkItem('first', 'done', null, 1200)
		const next = handle.enqueueWorkItem({ id: 'second', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1', dedupeKey: 'wf:one' }, 1300)
		expect(next.id).toBe('second')
		expect(handle.listWorkItems()).toHaveLength(2)
	})

	it('marks claimed work running and then finished', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)
		handle.enqueueWorkItem({ id: 'work', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1' }, 1000)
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

	it('recovers claimed and running work left behind by a restart', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task',
			pipelineId: 'wf',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'idle' },
		}, 1000)
		handle.enqueueWorkItem({ id: 'claimed', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1' }, 1000)
		handle.enqueueWorkItem({ id: 'queued', taskId: 'task', pipelineId: 'wf', runAsUserId: 'user-1' }, 1001)
		handle.claimNextWorkItem(1100)

		expect(handle.listRunningWorkItems()).toMatchObject([
			{ id: 'claimed', status: 'claimed' },
		])
		expect(handle.recoverInterruptedWorkItems(2000)).toEqual([{ id: 'claimed', taskId: 'task' }])
		expect(handle.listWorkItems()).toMatchObject([
			{ id: 'claimed', status: 'error', finishedAt: 2000 },
			{ id: 'queued', status: 'queued', finishedAt: null },
		])
	})
})
